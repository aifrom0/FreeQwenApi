import express from 'express';
import { sendMessage, getAllModels, getApiKeys, createChatV2, pollQwenTaskStatus, extractMediaUrl, pagePool, extractAuthToken, deleteChatV2, getAuthToken, getAvailableModelsFromFile } from './chat.js';
import { getAuthenticationStatus, getBrowserContext, ensureBrowserConnection } from '../browser/browser.js';
import { checkAuthentication } from '../browser/auth.js';
import { logInfo, logError, logDebug, logWarn } from '../logger/index.js';
import { resolveRequestedModel } from './modelMapping.js';
import { getStsToken, uploadFileToQwen, prepareOpenAIImages, assembleSplitHistoryOutcome } from './fileUpload.js';
import { loadHistory, saveHistory } from './chatHistory.js';
import { generateImage, getAvailableImageModels, checkImageApiAvailability } from './imageGeneration.js';
import { MAX_FILE_SIZE, UPLOADS_DIR, DEFAULT_MODEL, STREAMING_CHUNK_DELAY, CHAT_MEDIA_MODEL, ALLOW_UNSCOPED_SESSION_CHAT_RESTORE, AUTO_DELETE_CHATS, DELETE_FAILED_CHATS, MAX_PROMPT_CHARS, FALLBACK_UNKNOWN_MODEL, SPLIT_HISTORY_USER_MESSAGE, USE_RESPONSE_ID_PARENT, SESSION_FORK_ON_REWIND, SESSION_ALLOW_UNSCOPED, SESSION_ASSISTANT_DELTA, SESSION_VERIFY_ASSISTANT_TEXT, SESSION_VERIFY_EXPLICIT_HISTORY, CAPTCHA_WAIT_NONSTREAM_MS } from '../config.js';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';

import { FORGETMEAI_WATERMARK } from '../utils/branding.js';
import { applySessionSync, getSessionSyncStatus } from './sessionSync.js';
import { reasoningOptionsFromEffort } from './reasoning.js';
import { finalizeParsedToolCalls, toolNames, toolRequiredParams, splitQwenToolPrompt, buildContinuationDeltaPrompt, normalizeToolName, forcedToolName, enforceToolChoice, isToolChoiceViolation, isHallucinatedToolResultDrop, toolChoiceRequiresCall, describeMissingToolCall } from './toolCalls.js';
import { sessionStore, turnChatOwnership } from './sessionStore.js';
import { normalizeUsage } from './usage.js';
import { errorResponseStatus, errorTypeForResult, errorCodeForResult, nonStreamErrorBody, chatIdSurvivesCleanup as survivesCleanup, shouldDeleteChat, cleanedCompletionChoices, mediaErrorBody, pickImageUrl, finishReasonFor, stripApiVersion } from './resilience.js';

// Control messages (captcha status, upstream errors) must never go into
// `delta.content`: OpenAI clients concatenate that field into the assistant's
// answer, so the notice used to show up glued to the real model text. Emit an
// out-of-band chunk with an empty delta instead; clients ignore the extra field
// while the desktop alert / logs still carry the information.
function writeProxyNotice(writeSse, model, text, kind = 'notice', finishReason = null) {
    writeSse({
        id: 'chatcmpl-stream',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: model || DEFAULT_MODEL,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        proxy_notice: { kind, message: String(text) }
    });
}

// Terminal upstream errors need to be visible even in clients that ignore
// custom SSE fields. Emit the structured error + out-of-band notice, and only
// when the model has not produced any answer yet a short prefixed content line.
// Partial answers are never touched — injecting text there would duplicate or
// corrupt what the client already received. Captcha notices keep using
// writeProxyNotice() alone because the request will continue and produce an
// answer; putting them in `content` used to glue them onto that answer.
function writeProxyError(writeSse, model, text, hasContent = false, errorType = 'server_error', code = null) {
    const message = String(text);
    writeProxyNotice(writeSse, model, message, 'error');
    writeSse({
        id: 'chatcmpl-stream',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: model || DEFAULT_MODEL,
        error: { message, type: errorType, ...(code ? { code } : {}) },
        choices: [{ index: 0, delta: {}, finish_reason: null }]
    });
    if (!hasContent) {
        writeSse({
            id: 'chatcmpl-stream',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: model || DEFAULT_MODEL,
            choices: [{ index: 0, delta: { content: `⚠️ ${message}` }, finish_reason: null }]
        });
    }
}

// Function for generating a deterministic chatId based on history
function generateChatIdFromHistory(messages) {
    if (!Array.isArray(messages) || messages.length === 0) {
        return null;
    }

    // Filter out Open WebUI fake messages
    // Ignore messages that start with "### Task:" or "History:"
    const realMessages = messages.filter(m => {
        if (m.role !== 'user') return true;
        const content = typeof m.content === 'string' ? m.content : '';
        return !content.startsWith('### Task:') && !content.startsWith('History:');
    });

    // If only fake messages remain, use the originals
    const messagesToUse = realMessages.length > 0 ? realMessages : messages;

    // Use the content of the first real user message to create a stable ID
    const userMessages = messagesToUse
        .filter(m => m.role === 'user')
        .slice(0, 1) // Take the first user message
        .map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content))
        .join('||');

    if (!userMessages) return null;

    // Create a hash for the deterministic ID
    const hash = crypto
        .createHash('sha256')
        .update(userMessages)
        .digest('hex')
        .substring(0, 16);

    return `chat_${hash}`;
}

function normalizeIdValue(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number' || typeof value === 'bigint') return String(value);
    if (typeof value !== 'string') return null;

    const trimmed = value.trim();
    if (!trimmed) return null;

    const lower = trimmed.toLowerCase();
    if (lower === 'null' || lower === 'undefined') return null;

    return trimmed;
}

function pickFirstId(candidates) {
    for (const candidate of candidates) {
        const normalized = normalizeIdValue(candidate);
        if (normalized) return normalized;
    }
    return null;
}

function buildInternalChatIdFromHint(hint) {
    const normalizedHint = normalizeIdValue(hint);
    if (!normalizedHint) return null;

    const hash = crypto
        .createHash('sha256')
        .update(`client-conversation:${normalizedHint}`)
        .digest('hex')
        .substring(0, 16);

    return `chat_${hash}`;
}

function extractConversationHint(req) {
    const body = req.body || {};
    const metadata = body && typeof body.metadata === 'object' ? body.metadata : {};

    return pickFirstId([
        body.conversation_id,
        body.conversationId,
        body.chat_id,
        metadata.conversation_id,
        metadata.conversationId,
        metadata.chat_id,
        metadata.chatId,
        req.get?.('x-conversation-id'),
        req.get?.('x-openwebui-conversation-id'),
        req.get?.('x-chat-id'),
        req.get?.('x-openwebui-chat-id')
    ]);
}

function extractParentHint(req) {
    const body = req.body || {};
    const metadata = body && typeof body.metadata === 'object' ? body.metadata : {};

    return pickFirstId([
        body.parentId,
        body.parent_id,
        body.x_qwen_parent_id,
        body.response_id,
        metadata.parentId,
        metadata.parent_id,
        metadata.response_id,
        req.get?.('x-parent-id'),
        req.get?.('x-openwebui-parent-id')
    ]);
}

function isTruthyFlag(value) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value === 1;
    if (typeof value !== 'string') return false;
    return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function shouldForceNewChat(req) {
    const body = req.body || {};

    return [
        body.newChat,
        body.new_chat,
        body.resetChat,
        body.reset_chat,
        req.get?.('x-new-chat'),
        req.get?.('x-reset-chat')
    ].some(isTruthyFlag);
}

function shouldPersistSessionContext(scope = null) {
    const normalizedScope = normalizeIdValue(scope);
    return Boolean(normalizedScope) || ALLOW_UNSCOPED_SESSION_CHAT_RESTORE;
}

// Global cache for mapping between generated IDs and real Qwen chatIds
const chatIdMap = new Map();

function mapChatId(generatedId, qwenChatId) {
    if (generatedId) {
        chatIdMap.set(generatedId, qwenChatId);
        logDebug(`Chat mapping: ${generatedId} -> ${qwenChatId}`);
    }
}

function getChatIdFromMap(generatedId) {
    return generatedId ? chatIdMap.get(generatedId) : null;
}

// A "chat_..." value is an internal conversation key, not a Qwen chat. Return
// null so sendMessage creates the chat under the same account it sends with.
// (A live conversation is restored from the session with its real id + parent.)
function resolveQwenChatId(effectiveChatId) {
    if (effectiveChatId && effectiveChatId.startsWith('chat_')) return null;
    return effectiveChatId;
}

// After a failed turn the saved chat may be unusable: the next request then
// starts a new chat and resends the full history.
function forgetSessionChat(req, scope = null) {
    sessionToChatMap.delete(getScopedSessionKey(req, scope));
}
function isOpenWebUiMetaRequest(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return false;
    const lastUserMessage = messages.filter(m => m && m.role === 'user').pop();
    if (!lastUserMessage) return false;

    const content = lastUserMessage.content;
    if (Array.isArray(content)) return false; // multimodal / normal user message
    if (typeof content !== 'string') return false;

    const text = content.trimStart();

    // OpenWebUI background/meta prompts that should not reuse the main chatId/session.
    if (text.startsWith('### Task:')) return true;
    if (text.startsWith('History:')) return true;

    // Some variants embed history blocks and task instructions.
    if (text.includes('<chat_history>') && text.includes('### Task:')) return true;

    return false;
}

// ============================================
// SESSION SYSTEM FOR CHAT RESTORATION
// ============================================
// Scoped sessions (by conversation_id/chat_id) are always enabled.
// Unscoped fallback by IP + User-Agent works only in legacy mode
// via ALLOW_UNSCOPED_SESSION_CHAT_RESTORE=true.
const sessionToChatMap = new Map(); // session-key -> {chatId, parentId, timestamp}

// Every Qwen chat delete goes through here. The session evict handler and the per-request cleanup can
// target the same chat (a failed turn drops its session AND runs the cleanup); the second DELETE would
// only produce a spurious "delete returned false" warning. Resolves `null` for such a duplicate.
const recentlyDeletedChats = new Map(); // chatId -> timestamp
const pendingChatDeletes = new Set();   // in-flight deletes, awaited by drainSessionChats()
const DELETE_DEDUPE_MS = 10 * 60_000;

function deleteQwenChatOnce(chatId) {
    if (!chatId) return Promise.resolve(false);
    const now = Date.now();
    for (const [id, ts] of recentlyDeletedChats) {
        if (now - ts > DELETE_DEDUPE_MS) recentlyDeletedChats.delete(id);
    }
    if (recentlyDeletedChats.has(chatId)) {
        logDebug(`[chat-cleanup] ${chatId} already deleted, skipping duplicate delete`);
        return Promise.resolve(null);
    }
    recentlyDeletedChats.set(chatId, now);
    // A dead chat must not stay reachable through response-id mappings or idle sessions.
    sessionStore.forgetChat(chatId);
    const p = Promise.resolve()
        .then(() => deleteChatV2(chatId))
        .then(
            (ok) => { if (!ok) recentlyDeletedChats.delete(chatId); return ok; },
            (error) => { recentlyDeletedChats.delete(chatId); throw error; }
        )
        .finally(() => pendingChatDeletes.delete(p));
    pendingChatDeletes.add(p);
    return p;
}

// Called from index.js on shutdown BEFORE the browser is closed (deleting goes through the browser):
// releases every session so that its proxy-created chat is deleted instead of left behind.
export async function drainSessionChats(timeoutMs = 4000) {
    const released = sessionStore.drain('shutdown');
    if (released > 0) logInfo(`[session] shutdown: released ${released} session(s)`);
    if (pendingChatDeletes.size === 0) return;
    let timer;
    await Promise.race([
        Promise.allSettled([...pendingChatDeletes]),
        new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); })
    ]);
    clearTimeout(timer);
}

// One-shot chats (without conversation_id) are deleted from Qwen history:
// failed/empty - always (mode "failed"), successful - only with AUTO_DELETE_CHATS=all.
function cleanupEphemeralChat(result, requestContext = {}) {
    const { explicitChatId = null, effectiveChatId = null, isMeta = false, model = null, keepChat = false } = requestContext;
    const qwenChatId = result?.chatId;
    const failed = Boolean(result?.error) || !Array.isArray(result?.choices) || result.choices.length === 0;
    const mode = AUTO_DELETE_CHATS ? 'all' : (DELETE_FAILED_CHATS ? 'failed' : 'off');
    const base = { mode, qwenChatId, explicitChatId: explicitChatId || null, effectiveChatId: effectiveChatId || null, isMeta, failed, model: model || null };

    if (!qwenChatId) {
        logDebug(`[chat-cleanup] skip ${JSON.stringify({ ...base, reason: 'no_qwen_chat_id' })}`);
        return;
    }
    if (isMeta) {
        logDebug(`[chat-cleanup] skip ${JSON.stringify({ ...base, reason: 'meta_request' })}`);
        return;
    }

    // The next turn continues this chat (or it belongs to the client).
    if (keepChat) {
        logDebug(`[chat-cleanup] skip ${JSON.stringify({ ...base, reason: 'conversation_chat' })}`);
        return;
    }

    const shouldDelete = shouldDeleteChat({ autoDeleteAll: AUTO_DELETE_CHATS, deleteFailed: DELETE_FAILED_CHATS, failed });
    if (!shouldDelete) {
        logDebug(`[chat-cleanup] skip ${JSON.stringify({ ...base, reason: 'mode_does_not_apply' })}`);
        return;
    }

    logInfo(`[chat-cleanup] delete ${JSON.stringify({ ...base, reason: failed ? 'failed_or_empty' : 'mode_all' })}`);
    deleteQwenChatOnce(qwenChatId)
        .then((ok) => {
            if (ok === null) return;
            if (ok) logInfo(`[chat-cleanup] deleted ${JSON.stringify({ qwenChatId, model: model || null })}`);
            else logWarn(`[chat-cleanup] delete returned false ${JSON.stringify({ qwenChatId, model: model || null })}`);
        })
        .catch((error) => {
            logWarn(`[chat-cleanup] delete failed ${JSON.stringify({ qwenChatId, model: model || null, error: error?.message || String(error) })}`);
        });
}

// Never hand a chatId/parentId to the client when that chat is about to be
// deleted by the cleanup policy: the id is already stale on arrival.
function chatIdSurvivesCleanup(result, { keepChat = false, isMeta = false } = {}) {
    return survivesCleanup(result, {
        autoDeleteAll: AUTO_DELETE_CHATS,
        deleteFailed: DELETE_FAILED_CHATS,
        keepChat,
        isMeta
    });
}

function withoutDoomedChatIds(response, result, context) {
    if (chatIdSurvivesCleanup(result, context)) return response;
    const safe = { ...response };
    delete safe.chatId;
    delete safe.parentId;
    delete safe.x_qwen_chat_id;
    delete safe.x_qwen_parent_id;
    delete safe.response_id;
    return safe;
}

if (AUTO_DELETE_CHATS) {
    sessionStore.setEvictHandler((session, reason) => {
        if (!session?.proxyCreated || session?.hadExplicitChatId || !session?.chatId) return;
        logInfo(`[chat-cleanup] session evicted (${reason}): deleting ${session.chatId}`);
        deleteQwenChatOnce(session.chatId).catch((error) => {
            logWarn(`[chat-cleanup] evict delete failed for ${session.chatId}: ${error?.message || String(error)}`);
        });
    });
}
// Expire idle/spent sessions even when no request arrives (otherwise chats linger until the next plan()).
sessionStore.startPruneTimer();

function getSessionKey(req) {
    // Create a unique session key based on IP and User-Agent
    const ip = req.ip || req.connection.remoteAddress || 'unknown';
    const userAgent = req.get('user-agent') || 'unknown';
    return crypto.createHash('sha256').update(`${ip}||${userAgent}`).digest('hex');
}

function getScopedSessionKey(req, scope = null) {
    const baseKey = getSessionKey(req);
    const normalizedScope = normalizeIdValue(scope);
    return normalizedScope ? `${baseKey}::${normalizedScope}` : baseKey;
}

function getSavedChatId(req, scope = null) {
    const keysToTry = [getScopedSessionKey(req, scope)];

    for (const sessionKey of keysToTry) {
        const sessionData = sessionToChatMap.get(sessionKey);
        if (sessionData && (Date.now() - sessionData.timestamp) < 3600000) { // 1 hour
            return sessionData;
        }
    }

    return null;
}
function saveChatIdForSession(req, chatId, parentId, scope = null) {
    const sessionKey = getScopedSessionKey(req, scope);
    const normalizedScope = normalizeIdValue(scope);

    sessionToChatMap.set(sessionKey, {
        chatId,
        parentId,
        scope: normalizedScope,
        timestamp: Date.now()
    });

    const scopeSuffix = normalizedScope ? ` (scope=${normalizedScope})` : "";
    logDebug(`Saved chatId ${chatId} for session ${sessionKey.substring(0, 8)}${scopeSuffix}`);
}
// Clean up expired sessions every 10 minutes
setInterval(() => {
    const now = Date.now();
    const oneHourAgo = now - 3600000;
    let cleaned = 0;
    for (const [key, value] of sessionToChatMap.entries()) {
        if (value.timestamp < oneHourAgo) {
            sessionToChatMap.delete(key);
            cleaned++;
        }
    }
    if (cleaned > 0) {
        logDebug(`Cleaned ${cleaned} expired sessions`);
    }
}, 600000); // 10 minutes

const router = express.Router();

// SSE comment lines keep clients/proxies from timing out while Qwen is working.
const SSE_HEARTBEAT_MS = Number(process.env.SSE_HEARTBEAT_MS) || 15_000;

// Aborts when the client goes away before the response is finished. Create it
// before the first await: a 'close' that already fired is never replayed.
function clientAbortSignal(res) {
    const controller = new AbortController();
    const abortIfUnfinished = () => {
        if (!res.writableEnded) controller.abort();
    };
    res.on('close', abortIfUnfinished);
    if (res.destroyed) abortIfUnfinished();
    return controller.signal;
}

function startSseHeartbeat(res) {
    const beat = () => {
        if (!res.writableEnded && !res.destroyed) res.write(': keep-alive\n\n');
    };
    beat();
    const timer = setInterval(beat, SSE_HEARTBEAT_MS);
    res.on('close', () => clearInterval(timer));
}

// --- Fresh-chat retry input -------------------------------------------------

// prepareOpenAIImages() splices content arrays: copy them and their messages.
function cloneMessages(messages) {
    return messages.map(msg => (msg && typeof msg === 'object'
        ? { ...msg, content: Array.isArray(msg.content) ? [...msg.content] : msg.content }
        : msg));
}

// A retry that switches to a brand-new Qwen chat has neither the history nor its
// attachments there: rebuild both from the client's original messages.
async function buildFreshChatInput(originalMessages, { tools, toolChoice, signal }) {
    const messages = cloneMessages(originalMessages);
    const prepared = await prepareOpenAIImages(messages, { includeHistory: true, signal });
    if (prepared.aborted) return { error: 'Client disconnected' };
    if (prepared.error) return { error: prepared.error };
    const hasTools = Array.isArray(tools) && tools.length > 0;
    // Attachments the client passed ready-made in messages[].files.
    const clientFiles = hasTools ? [] : messages.filter(m => m?.role === 'user').flatMap(m => m.files || []);
    const uniqueClientFiles = [...new Map(clientFiles.map(f => [f?.id || f?.url || f, f])).values()];
    const allFiles = [...uniqueClientFiles, ...prepared.files];
    const split = hasTools ? splitQwenToolPrompt(messages, tools, toolChoice, { splitHistory: SPLIT_HISTORY_USER_MESSAGE }) : null;
    const splitOutcome = SPLIT_HISTORY_USER_MESSAGE
        ? assembleSplitHistoryOutcome(messages, prepared.fileEntries, allFiles, { includeClientFiles: !hasTools, twoTurn: split, toolFormat: hasTools ? 'fence' : 'text' })
        : { used: false, historyMessage: null, historyFiles: [], files: allFiles };

    return {
        message: splitOutcome.used ? splitOutcome.messageContent : (hasTools ? split.messageContent : buildStatelessTranscript(messages)),
        historyMessage: splitOutcome.historyMessage,
        historyFiles: splitOutcome.historyFiles,
        systemMessage: hasTools ? split.systemMessage : extractSystemMessage(messages),
        files: splitOutcome.files,
        tokenObj: prepared.tokenObj
    };
}

// --- Multer for file uploads ------------------------------------------------

const storage = multer.diskStorage({
    destination(req, file, cb) {
        const uploadDir = path.join(process.cwd(), UPLOADS_DIR);
        if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
        cb(null, uploadDir);
    },
    filename(req, file, cb) {
        cb(null, Date.now() + '-' + crypto.randomBytes(8).toString('hex') + '-' + file.originalname);
    }
});

const upload = multer({ storage, limits: { fileSize: MAX_FILE_SIZE } });

// --- Session sync (CDP observer) --------------------------------------------
// Registered before authMiddleware: the browser-side observer cannot carry an
// API key, so it uses a custom header + loopback + allowed-origin checks.
function syncAuthorized(req, res, next) {
    if (req.get('x-qwen-sync') !== '1') {
        return res.status(403).json({ error: 'Sync header required' });
    }
    const ip = req.socket?.remoteAddress || '';
    if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') {
        logWarn(`Blocked non-local session sync from ${ip}`);
        return res.status(403).json({ error: 'Session sync is loopback-only' });
    }
    const origin = req.get('origin');
    const allowed = !origin || origin === 'https://chat.qwen.ai';
    if (!allowed) return res.status(403).json({ error: 'Sync origin not allowed' });
    if (origin) res.set('Access-Control-Allow-Origin', origin);
    if (!String(req.get('content-type') || '').startsWith('application/json') && req.method !== 'GET') {
        return res.status(415).json({ error: 'Content-Type must be application/json' });
    }
    next();
}

router.get('/session/sync', syncAuthorized, (req, res) => {
    res.json(getSessionSyncStatus());
});

router.post('/session/sync', syncAuthorized, (req, res) => {
    const result = applySessionSync(req.body);
    if (result.error) return res.status(400).json(result);
    res.json(result);
});

// --- Auth middleware ---------------------------------------------------------

function authMiddleware(req, res, next) {
    const apiKeys = getApiKeys();
    if (apiKeys.length === 0) return next();

    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        logError('Missing or invalid authorization header');
        return res.status(401).json({ error: 'Authorization required' });
    }

    const token = authHeader.substring(7).trim();
    if (!apiKeys.includes(token)) {
        logError('Unauthorized invalid API key');
        return res.status(401).json({ error: 'Invalid token' });
    }
    next();
}

router.use(authMiddleware);
router.use((req, res, next) => {
    req.url = stripApiVersion(req.url);
    next();
});

// --- Helpers: message parsing -----------------------------------------------

function isSystemRole(msg) {
    return msg?.role === 'system' || msg?.role === 'developer';
}

// Qwen needs plain strings; OpenAI clients may send arrays of parts and may use
// the `developer` role instead of `system`.
function extractSystemMessage(messages) {
    return messages.filter(isSystemRole)
        .map(msg => stringifyOpenAIContent(msg.content))
        .filter(Boolean)
        .join('\n\n') || null;
}

function parseOpenAIMessages(messages) {
    const systemMessage = extractSystemMessage(messages);
    const lastUserMessage = messages.filter(msg => msg.role === 'user').pop();

    if (!lastUserMessage) {
        return { messageContent: null, systemMessage };
    }

    let messageContent = lastUserMessage.content;

    // Convert OpenAI format content array to internal format
    if (Array.isArray(messageContent)) {
        messageContent = messageContent.map(item => {
            if (item.type === 'text') {
                return { type: 'text', text: item.text };
            } else if (item.type === 'image_url' && item.image_url) {
                // OpenAI Format: image_url: { url: '...' }
                return { type: 'image', image: item.image_url.url };
            } else if (item.type === 'image') {
                // Already in internal format
                return { type: 'image', image: item.image };
            }
            return item;
        });
        if (messageContent.every(item => item?.type === 'text')) {
            messageContent = messageContent.map(item => item.text || '').join('\n');
        }
    }

    return { messageContent, systemMessage };
}

function buildCombinedTools(tools, functions, toolChoice) {
    const combinedTools = tools || (functions ? functions.map(fn => ({ type: 'function', function: fn })) : null);
    return { combinedTools, toolChoice };
}

function stringifyOpenAIContent(content) {
    if (content === null || content === undefined) return '';
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map(item => {
            if (!item) return '';
            if (typeof item === 'string') return item;
            if (item.type === 'text' || item.type === 'input_text' || item.type === 'output_text') return item.text || '';
            if (item.type === 'image_url') return `[image: ${item.image_url?.url || ''}]`;
            if (item.type === 'image') return `[image: ${item.image || ''}]`;
            if (item.type === 'file' || item.type === 'input_file') {
                const name = item.file?.filename || item.file?.name || item.filename || item.name
                    || (typeof item.file === 'string' ? item.file : '') || item.file?.file_id || 'attachment';
                return `[file: ${name}]`;
            }
            return JSON.stringify(item);
        }).filter(Boolean).join('\n');
    }
    return JSON.stringify(content);
}

function buildStatelessTranscript(messages) {
    const parts = [];
    for (const msg of messages || []) {
        if (!msg || isSystemRole(msg)) continue;
        if (msg.role === 'user') {
            parts.push(`User: ${stringifyOpenAIContent(msg.content)}`);
        } else if (msg.role === 'assistant') {
            const text = stringifyOpenAIContent(msg.content);
            if (text) parts.push(`Assistant: ${text}`);
            if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
                parts.push(`Assistant tool calls: ${JSON.stringify(msg.tool_calls)}`);
            }
        } else if (msg.role === 'tool') {
            const name = msg.name || msg.tool_call_id || 'tool';
            parts.push(`Tool result (${name}): ${stringifyOpenAIContent(msg.content)}`);
        } else {
            parts.push(`${msg.role || 'message'}: ${stringifyOpenAIContent(msg.content)}`);
        }
    }
    return parts.join('\n');
}


function hasOpenAIToolState(messages) {
    return (messages || []).some(msg =>
        msg?.role === 'tool' ||
        msg?.role === 'function' ||
        (msg?.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) ||
        (msg?.role === 'assistant' && msg.function_call)
    );
}

function shouldFoldOpenAITranscript(messages, combinedTools, effectiveChatId) {
    const nonSystemMessages = (messages || []).filter(msg => msg && !isSystemRole(msg));
    if (nonSystemMessages.length === 0) return false;

    // Hermes/OpenAI agents send the full state every request. After a tool call the
    // next request often ends with role=tool, not role=user. Qwen Chat has no native
    // OpenAI tool-result role, so preserving context means folding the whole OpenAI
    // transcript into a single user message for that turn.
    if (hasOpenAIToolState(messages)) return true;

    // If FreeQwenApi is used as a stateless OpenAI-compatible endpoint and no
    // conversation id/chat id was provided, keep the complete client-side history.
    if (!effectiveChatId && nonSystemMessages.length > 1) return true;

    // When tools are available, prefer the OpenAI transcript over Qwen's opaque web
    // chat memory on multi-message turns. This keeps Hermes skill/tool discipline in
    // the prompt visible to Qwen instead of depending on previous web-chat state.
    if (Array.isArray(combinedTools) && combinedTools.length > 0 && nonSystemMessages.length > 1) return true;

    return false;
}

function prepareOpenAIMessageInput(messages, combinedTools, effectiveChatId) {
    const lastUserMessage = (messages || []).filter(msg => msg && msg.role === 'user').pop();
    if (shouldFoldOpenAITranscript(messages, combinedTools, effectiveChatId)) {
        return {
            messageContent: buildStatelessTranscript(messages),
            files: lastUserMessage?.files || [],
            folded: true,
            missingUser: false
        };
    }

    if (!lastUserMessage) {
        return { messageContent: null, files: [], folded: false, missingUser: true };
    }

    return {
        messageContent: lastUserMessage.content,
        files: lastUserMessage.files || [],
        folded: false,
        missingUser: false
    };
}

function normalizeOpenAIToolCalls(toolCalls = []) {
    return toolCalls.map((call, index) => ({
        id: call.id || `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
        type: 'function',
        function: {
            name: call?.function?.name || call?.name,
            arguments: typeof call?.function?.arguments === 'string' ? call.function.arguments : JSON.stringify(call?.function?.arguments || call?.arguments || {})
        },
        index
    })).filter(c => c.function.name);
}

function resolveToolCalls(result, combinedTools, toolChoice = null) {
    if (toolChoice === 'none') return { calls: [], dropped: [], cleanText: '' };
    if (!Array.isArray(combinedTools) || combinedTools.length === 0) return { calls: [], dropped: [], cleanText: '' };
    const normalized = Array.isArray(result?.tool_calls_normalized) ? result.tool_calls_normalized : null;
    if (normalized) {
        // chat.js sends the prose with the fence/JSON removed; keep it instead
        // of silently dropping it when tool_calls are present.
        const choice = enforceToolChoice(normalized, toolChoice);
        const priorDropped = Array.isArray(result?.tool_calls_dropped)
            ? result.tool_calls_dropped
            : (result?.native_tool_dropped || []);
        return {
            calls: normalizeOpenAIToolCalls(choice.calls),
            dropped: [...priorDropped, ...choice.dropped],
            cleanText: typeof result?.tool_calls_clean_text === 'string' ? result.tool_calls_clean_text.trim() : ''
        };
    }
    const finalized = finalizeParsedToolCalls({
        content: result?.choices?.[0]?.message?.content || '',
        nativeCalls: result?.native_tool_calls,
        nativeDropped: result?.native_tool_dropped,
        allowedToolNames: toolNames(combinedTools),
        requiredToolParams: toolRequiredParams(combinedTools),
        toolChoice
    });
    return {
        calls: normalizeOpenAIToolCalls(finalized.merged),
        dropped: finalized.dropped,
        cleanText: finalized.cleanText
    };
}

function buildOpenAIToolResponse(result, mappedModel, toolCalls, cleanText = '', reasoning = '', usageContext = {}) {
    const msg = {
        role: 'assistant',
        // prose before the tool_call fence (if any) goes in content; null otherwise
        content: cleanText || null,
        tool_calls: toolCalls.map(({ index, ...call }) => call)
    };
    // Always surface thinking/reasoning alongside tool_calls (mirrors Python server.py)
    const reasoningContent = reasoning || result?.choices?.[0]?.message?.reasoning_content || '';
    if (reasoningContent) msg.reasoning_content = reasoningContent;
    const usage = normalizeUsage(result?.usage, {
        ...usageContext,
        completionText: cleanText,
        reasoningText: reasoningContent,
        toolCalls
    });
    return {
        id: result.id || 'chatcmpl-' + Date.now(),
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: result.model || mappedModel || DEFAULT_MODEL,
        choices: [{
            index: 0,
            message: msg,
            finish_reason: 'tool_calls'
        }],
        usage,
        chatId: result.chatId,
        parentId: result.parentId || result.response_id || null,
        response_id: result.response_id || result.parentId || null,
        x_qwen_chat_id: result.chatId,
        x_qwen_parent_id: result.parentId || result.response_id || null
    };
}

function writeToolCallsSse(res, mappedModel, result, toolCalls, cleanText = '', reasoning = '', options = {}) {
    const base = {
        id: result.id || 'chatcmpl-stream',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: result.model || mappedModel || DEFAULT_MODEL
    };
    // 1) role chunk
    res.write('data: ' + JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }]
    }) + '\n\n');
    // 2) reasoning_content chunk (thinking) — skip if already streamed incrementally
    const reasoningContent = reasoning || result?.choices?.[0]?.message?.reasoning_content || '';
    if (reasoningContent && !options.skipReasoning) {
        res.write('data: ' + JSON.stringify({
            ...base,
            choices: [{ index: 0, delta: { reasoning_content: reasoningContent }, finish_reason: null }]
        }) + '\n\n');
    }
    // 3) prose text before tool_call fences (if any)
    if (cleanText) {
        res.write('data: ' + JSON.stringify({
            ...base,
            choices: [{ index: 0, delta: { content: cleanText }, finish_reason: null }]
        }) + '\n\n');
    }
    // 4) tool_call chunks
    for (const call of toolCalls) {
        res.write('data: ' + JSON.stringify({
            ...base,
            choices: [{
                index: 0,
                delta: {
                    tool_calls: [{
                        index: call.index,
                        id: call.id,
                        type: 'function',
                        function: call.function
                    }]
                },
                finish_reason: null
            }]
        }) + '\n\n');
    }
    // 5) finish chunk with normalized/estimated usage so clients like OpenCode
    // can track context size and trigger compaction.
    const usage = normalizeUsage(result?.usage, {
        ...(options.usageContext || {}),
        completionText: cleanText,
        reasoningText: reasoningContent,
        toolCalls
    });
    res.write('data: ' + JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage,
        ...(options.survived ? {
            x_qwen_chat_id: result.chatId,
            x_qwen_parent_id: result.parentId || result.response_id || null,
            response_id: result.response_id || result.parentId || null
        } : {})
    }) + '\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
}

// --- Helpers: streaming -----------------------------------------------------

    async function handleStreamingResponse(res, mappedModel, messageContent, chatId, parentId, combinedTools, toolChoice, systemMessage) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');

        const writeSse = (payload) => res.write('data: ' + JSON.stringify(payload) + '\n\n');

        writeSse({
            id: 'chatcmpl-stream', object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000), model: mappedModel,
            choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }]
        });

        let hasStreamedChunks = false;
        try {
            const result = await sendMessage(messageContent, mappedModel, chatId, parentId, null, combinedTools, toolChoice, systemMessage);
            let streamedContent = '';

            if (result.error) {
                writeProxyError(writeSse, mappedModel, `Error: ${result.error}`, Boolean(result.quotaLimited), errorTypeForResult(result), errorCodeForResult(result));
            } else if (result.choices?.[0]?.message) {
                const content = String(result.choices[0].message.content || '');
                streamedContent = content;
                const codePoints = Array.from(content);
                const chunkSize = 16;
                for (let i = 0; i < codePoints.length; i += chunkSize) {
                    hasStreamedChunks = true;
                    writeSse({
                        id: 'chatcmpl-stream', object: 'chat.completion.chunk',
                        created: Math.floor(Date.now() / 1000), model: mappedModel,
                        choices: [{ index: 0, delta: { content: codePoints.slice(i, i + chunkSize).join('') }, finish_reason: null }]
                    });
                    await new Promise(r => setTimeout(r, STREAMING_CHUNK_DELAY));
                }
            }

            const usage = normalizeUsage(result?.usage, {
                promptText: typeof messageContent === 'string' ? messageContent : '',
                completionText: streamedContent,
                reasoningText: result?.choices?.[0]?.message?.reasoning_content || ''
            });
            writeSse({
                id: 'chatcmpl-stream', object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000), model: mappedModel,
                choices: [{ index: 0, delta: {}, finish_reason: finishReasonFor(result) }],
                usage
            });
            res.write('data: [DONE]\n\n');
            res.end();
        } catch (error) {
            logError('Error handling streaming request', error);
            writeProxyError(writeSse, mappedModel, 'Internal server error', hasStreamedChunks);
            writeSse({
                id: 'chatcmpl-stream', object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000), model: mappedModel,
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
            });
            res.write('data: [DONE]\n\n');
            res.end();
        }
    }

    function handleNonStreamingResponse(res, result, mappedModel) {
        if (result.error) {
            const { status, body } = nonStreamErrorBody(result);
            return res.status(status).json(body);
        }

        const msg = result.choices?.[0]?.message;
        res.json({
            id: result.id || 'chatcmpl-' + Date.now(),
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: result.model || mappedModel,
            choices: result.choices || [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
            usage: normalizeUsage(result.usage, {
                completionText: msg?.content || '',
                reasoningText: msg?.reasoning_content || ''
            }),
            chatId: result.chatId,
            parentId: result.parentId
        });
    }

    // --- Routes -----------------------------------------------------------------

    router.post('/chat', async (req, res) => {
        // Before the first await, so a stop during attachment upload is not lost.
        const signal = clientAbortSignal(res);
        try {
            const { message, messages, model, chatId, parentId, stream, chatType, size, waitForCompletion } = req.body;

            // Support both message and messages for compatibility
            let messageContent = message;
            let systemMessage = null;
            let allMessages = messages; // Preserve full history
            const isMeta = isOpenWebUiMetaRequest(messages);
            let effectiveParentId = normalizeIdValue(parentId) || extractParentHint(req);
            let effectiveChatId = normalizeIdValue(chatId);
            if (!effectiveChatId && effectiveParentId) {
                effectiveChatId = sessionStore.getChatIdByResponseId(effectiveParentId);
            }
            if (effectiveChatId && !effectiveParentId && Array.isArray(messages) && messages.length > 1) {
                // Cannot determine responseId for multi-turn continuation -> start new chat with full history
                effectiveChatId = null;
            }

            if (messages && Array.isArray(messages)) {
                const parsed = parseOpenAIMessages(messages);
                systemMessage = parsed.systemMessage;
                if (parsed.messageContent) messageContent = parsed.messageContent;
            }

            if (!messageContent) {
                logError('Request without message');
                return res.status(400).json({ error: 'Message not specified' });
            }

            if (systemMessage) {
                logInfo(`System message: ${systemMessage.substring(0, 50)}${systemMessage.length > 50 ? '...' : ''}`);
            }
            if (effectiveChatId && !isMeta) {
                logInfo(`Using chatId: ${effectiveChatId}, parentId: ${effectiveParentId || 'null'}`);
            } else if (isMeta) {
                logDebug('OpenWebUI meta-request: using separate chat (no history link)');
            }
            if (allMessages && allMessages.length > 1) {
                logInfo(`History contains ${allMessages.length} messages`);
            }

            const resolvedModel = resolveRequestedModel(model, DEFAULT_MODEL, getAvailableModelsFromFile());
            if (!resolvedModel.model) {
                logWarn(`[model-resolve] unsupported ${JSON.stringify({ requested: model, reason: resolvedModel.reason, endpoint: '/api/chat' })}`);
                return res.status(400).json({ error: { message: `Model "${model}" is not supported by this proxy.`, type: 'invalid_request_error', code: 'model_not_supported' } });
            }
            const mappedModel = resolvedModel.model;
            if (resolvedModel.requested && resolvedModel.requested !== mappedModel) {
                logInfo(`[model-resolve] ${JSON.stringify({ requested: resolvedModel.requested, mapped: mappedModel, reason: resolvedModel.reason, endpoint: '/api/chat' })}`);
            } else {
                logDebug(`[model-resolve] ${JSON.stringify({ requested: resolvedModel.requested, mapped: mappedModel, reason: resolvedModel.reason, endpoint: '/api/chat' })}`);
            }
            logInfo(`Using model: ${mappedModel}`);

            // Qwen takes attachments in messages[].files and only plain-text
            // content, so upload them before any transcript is built.
            const hasUserTurn = Array.isArray(messages) && messages.some(m => m?.role === 'user');
            // Meta requests get a separate new chat (sendMessage below gets null), so every
            // "is there an existing Qwen chat" decision must use the same value.
            const knownChatId = isMeta ? null : effectiveChatId;
            const turns = hasUserTurn ? cloneMessages(messages)
                : Array.isArray(message) ? [{ role: 'user', content: [...message] }] : null;
            let files = null;
            let attachmentTokenObj = null;
            let prepareFreshChat = null;
            if (turns) {
                // A continued chat only needs this turn; keep the untouched input
                // so a retry that must switch chats can re-attach everything.
                const originalTurns = knownChatId && turns.length > 1 ? cloneMessages(turns) : null;
                const prepared = await prepareOpenAIImages(turns, { includeHistory: !knownChatId, signal });
                if (prepared.aborted || signal.aborted) {
                    logInfo('Client disconnected during attachment upload; nothing sent to Qwen');
                    return res.end();
                }
                if (prepared.error) {
                    return res.status(400).json({ error: { message: prepared.error, type: 'invalid_request_error' } });
                }
                if (prepared.files.length) {
                    files = prepared.files;
                    attachmentTokenObj = prepared.tokenObj;
                    logInfo(`Prepared ${files.length} attachment(s) for Qwen`);
                }
                if (originalTurns) {
                    prepareFreshChat = () => buildFreshChatInput(originalTurns, { tools: null, toolChoice: null, signal });
                }
                const current = parseOpenAIMessages(turns).messageContent;
                if (current) messageContent = stringifyOpenAIContent(current);
            }

            // A fresh-chat retry must resend the whole client-side transcript:
            // the new Qwen chat has no memory of previous turns.
            const freshChatMessage = turns && turns.length > 1
                ? buildStatelessTranscript(turns)
                : messageContent;
            // No chatId means a brand-new Qwen chat with no server-side memory.
            // Fold the whole client transcript into the first message.
            if (!knownChatId && freshChatMessage !== messageContent) messageContent = freshChatMessage;

            logInfo(`Received request: ${typeof messageContent === 'string' ? messageContent.substring(0, 50) + (messageContent.length > 50 ? '...' : '') : 'Composite message'}`);

            // Streaming support for OpenWebUI
            if (stream) {
                res.setHeader('Content-Type', 'text/event-stream');
                res.setHeader('Cache-Control', 'no-cache');
                res.setHeader('Connection', 'keep-alive');
                // Important for OpenWebUI - do not buffer
                res.setHeader('X-Accel-Buffering', 'no');

                const writeSse = (payload) => {
                    res.write('data: ' + JSON.stringify(payload) + '\n\n');
                };

                let hasStreamedChunks = false;
                let streamedContent = '';
                let streamedReasoning = '';
                try {
                    // Setup streaming callback
                    let streamingCallback = null;
                    if (stream) {
                        streamingCallback = (chunk) => {
                            hasStreamedChunks = true;
                            streamedContent += chunk;
                            writeSse({
                                id: 'chatcmpl-' + Date.now(),
                                object: 'chat.completion.chunk',
                                created: Math.floor(Date.now() / 1000),
                                model: mappedModel || DEFAULT_MODEL,
                                choices: [
                                    { index: 0, delta: { content: chunk }, finish_reason: null }
                                ]
                            });
                        };
                    }

                    // Handle reasoning / thinking stream
                    const reasoningOptions = reasoningOptionsFromEffort(req.body?.reasoning_effort);
                    let hasStreamedReasoning = false;
                    const reasoningCallback = (chunk) => {
                        hasStreamedReasoning = true;
                        streamedReasoning += chunk;
                        writeSse({
                            id: 'chatcmpl-' + Date.now(),
                            object: 'chat.completion.chunk',
                            created: Math.floor(Date.now() / 1000),
                            model: mappedModel || DEFAULT_MODEL,
                            choices: [
                                { index: 0, delta: { reasoning_content: chunk }, finish_reason: null }
                            ]
                        });
                    };

                    const result = await sendMessage(
                        messageContent,
                        mappedModel,
                        isMeta ? null : effectiveChatId,
                        isMeta ? null : effectiveParentId,
                        files,
                        null,
                        null,
                        systemMessage,
                        't2t',
                        null,
                        true,
                        0,
                        streamingCallback,
                        {
                            signal,
                            tokenObj: attachmentTokenObj,
                            prepareFreshChat,
                            ...reasoningOptions,
                            onReasoning: reasoningCallback,
                            freshChatMessage,
                            // Captcha notice must reach the client immediately,
                            // but as an out-of-band chunk — never as delta.content,
                            // which clients would glue onto the model's answer.
                            onCaptcha: (text) => writeProxyNotice(writeSse, mappedModel || DEFAULT_MODEL, text, 'captcha')
                        }
                    );

                    if (!hasStreamedReasoning && result?.choices?.[0]?.message?.reasoning_content) {
                        reasoningCallback(result.choices[0].message.reasoning_content);
                    }
                    if (!result?.error && result?.chatId && result?.response_id && !isMeta) {
                        sessionStore.recordResponseId(result.response_id, result.chatId);
                    }

                    if (result.error) {
                        writeProxyError(writeSse, mappedModel || DEFAULT_MODEL, `Error: ${result.error}`, hasStreamedChunks || Boolean(result.quotaLimited), errorTypeForResult(result), errorCodeForResult(result));
                    } else if (!hasStreamedChunks && result.choices && result.choices[0] && result.choices[0].message && result.choices[0].message.content) {
                        // Qwen returned JSON/normal response instead of SSE - send final as single chunk
                        const content = result.choices[0].message.content;
                        logDebug(`JSON response content length: ${content.length}`);
                        if (typeof streamingCallback === 'function') {
                            streamingCallback(content);
                        } else {
                            streamedContent += content;
                            writeSse({
                                id: 'chatcmpl-stream',
                                object: 'chat.completion.chunk',
                                created: Math.floor(Date.now() / 1000),
                                model: mappedModel || DEFAULT_MODEL,
                                choices: [
                                    { index: 0, delta: { content }, finish_reason: null }
                                ]
                            });
                        }
                    } else {
                        logDebug(`Result structure: ${JSON.stringify(Object.keys(result))}`);
                    }
                    // Chunks were already sent via streamingCallback, don't duplicate!

                    // Final chunk with usage
                    const usage = normalizeUsage(result?.usage, {
                        promptText: typeof messageContent === 'string' ? messageContent : '',
                        messages: allMessages,
                        completionText: result?.choices?.[0]?.message?.content || streamedContent,
                        reasoningText: result?.choices?.[0]?.message?.reasoning_content || streamedReasoning
                    });
                    writeSse({
                        id: 'chatcmpl-' + Date.now(),
                        object: 'chat.completion.chunk',
                        created: Math.floor(Date.now() / 1000),
                        model: mappedModel || DEFAULT_MODEL,
                        choices: [
                            { index: 0, delta: {}, finish_reason: finishReasonFor(result) }
                        ],
                        usage
                    });
                    res.write('data: [DONE]\n\n');
                    res.end();
                    return;
                } catch (error) {
                    logError('Error handling streaming request', error);
                    writeProxyError(writeSse, mappedModel || DEFAULT_MODEL, 'Internal server error', hasStreamedChunks);
                    writeSse({
                        id: 'chatcmpl-stream',
                        object: 'chat.completion.chunk',
                        created: Math.floor(Date.now() / 1000),
                        model: mappedModel || DEFAULT_MODEL,
                        choices: [
                            { index: 0, delta: {}, finish_reason: 'stop' }
                        ]
                    });
                    res.write('data: [DONE]\n\n');
                    res.end();
                    return;
                }
            }

            const result = await sendMessage(messageContent, mappedModel, isMeta ? null : effectiveChatId, isMeta ? null : effectiveParentId, files, null, null, systemMessage, chatType || 't2t', size || null, waitForCompletion ?? true, 0, null, {
                ...reasoningOptionsFromEffort(req.body?.reasoning_effort),
                freshChatMessage,
                prepareFreshChat,
                tokenObj: attachmentTokenObj,
                signal
            });
            if (!result?.error && result?.chatId && result?.response_id && !isMeta) {
                sessionStore.recordResponseId(result.response_id, result.chatId);
            }

            if (result.choices && result.choices[0] && result.choices[0].message) {
                const responseLength = result.choices[0].message.content ? result.choices[0].message.content.length : 0;
                logInfo(`Response successfully formatted for request, response length: ${responseLength}`);

                // Save chat history
                if (result.chatId) {
                    try {
                        const currentChat = loadHistory(result.chatId);
                        const updatedMessages = allMessages || [
                            { role: 'user', content: messageContent },
                            { role: 'assistant', content: result.choices[0].message.content }
                        ];
                        saveHistory(result.chatId, { ...currentChat, messages: updatedMessages });
                    } catch (e) {
                        logDebug(`Failed to save history: ${e.message}`);
                    }
                }
            } else if (result.error) {
                logInfo(`Received error in response: ${result.error}`);
            }

            res.json(result);
        } catch (error) {
            logError('Error processing request', error);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    router.get('/health', async (req, res) => {
        try {
            const modelData = getAllModels();
            const session = getSessionSyncStatus();
            const token = getAuthToken();
            res.json({
                ok: Boolean(token) || session.ok,
                service: 'FreeQwenApi',
                watermark: FORGETMEAI_WATERMARK,
                baseUrl: '/api',
                models: modelData.models.length,
                session: {
                    synced: session.ok,
                    capturedAt: session.capturedAt || null,
                    tokenExp: session.tokenExp || null
                },
                timestamp: new Date().toISOString()
            });
        } catch (error) {
            logError('Health check error', error);
            res.status(500).json({ ok: false, error: 'Health check failed' });
        }
    });

    router.get('/models', async (req, res) => {
        try {
            logInfo('Request for model list');
            const modelsRaw = getAllModels();
            const openAiModels = {
                object: 'list',
                data: modelsRaw.models.map(m => ({
                    id: m.id || m.name || m,
                    object: 'model',
                    created: 0,
                    owned_by: 'qwen',
                    permission: []
                }))
            };
            logInfo(`Returned ${openAiModels.data.length} models (OpenAI format)`);
            res.json(openAiModels);
        } catch (error) {
            logError('Error getting model list', error);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    // Proxy for external media (images/videos/files from Qwen CDN).
    // Required because fetch-blob from CDN side is blocked by CORS. Strict whitelist + SSRF-guard.
    const DOWNLOAD_HOSTS = ['qwenlm.ai', 'aliyuncs.com', 'alicdn.com', 'aliyun.com'];
    // URL validation for proxy: only https, no IP literals/localhost, hostname in whitelist
    // of trusted Qwen/Aliyun CDN (domains are not controllable by arbitrary IPs - DNS-rebinding inapplicable).
    function validateDownloadUrl(raw) {
        let u;
        try { u = new URL(String(raw)); } catch { return null; }
        if (u.protocol !== 'https:') return null;
        const host = u.hostname.toLowerCase();
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':') || host === 'localhost') return null;
        if (!DOWNLOAD_HOSTS.some(d => host === d || host.endsWith('.' + d))) return null;
        return u;
    }
    router.get('/download', async (req, res) => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 60_000);
        try {
            if (!req.query.url) { clearTimeout(timer); return res.status(400).json({ error: 'Parameter url is required' }); }
            let u = validateDownloadUrl(req.query.url);
            if (!u) { clearTimeout(timer); return res.status(403).json({ error: 'URL not allowed (only https and Qwen/Aliyun CDN domains)' }); }

            // Redirects are not followed automatically - each hop is validated anew (protection against SSRF via redirect).
            let upstream, hops = 0;
            for (; ;) {
                upstream = await fetch(u.toString(), { redirect: 'manual', signal: ctrl.signal });
                if (upstream.status >= 300 && upstream.status < 400) {
                    const loc = upstream.headers.get('location');
                    let next = null;
                    if (loc) { try { next = validateDownloadUrl(new URL(loc, u).toString()); } catch { next = null; } }
                    if (!loc || ++hops > 3) { clearTimeout(timer); return res.status(502).json({ error: 'Too many redirects' }); }
                    if (!next) { clearTimeout(timer); return res.status(403).json({ error: 'Redirect to disallowed address' }); }
                    u = next; continue;
                }
                break;
            }
            if (!upstream.ok || !upstream.body) { clearTimeout(timer); return res.status(502).json({ error: `Upstream returned ${upstream.status}` }); }

            const name = String(req.query.name || u.pathname.split('/').pop() || 'download')
                .replace(/[^\w.\-]+/g, '_').slice(0, 120) || 'download';
            res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
            const ct = upstream.headers.get('content-type'); if (ct) res.setHeader('Content-Type', ct);
            const len = upstream.headers.get('content-length'); if (len) res.setHeader('Content-Length', len);

            const reader = upstream.body.getReader();
            res.on('close', () => { reader.cancel().catch(() => { }); });
            for (; ;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!res.write(Buffer.from(value))) await new Promise(r => res.once('drain', r));
            }
            clearTimeout(timer);
            res.end();
        } catch (error) {
            clearTimeout(timer);
            logError('Proxy streaming error', error);
            if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
            else try { res.end(); } catch { /* noop */ }
        }
    });

    router.get('/status', async (req, res) => {
        try {
            logInfo('Auth status request');
            const session = getSessionSyncStatus();
            await ensureBrowserConnection();
            const browserContext = getBrowserContext();
            if (!browserContext) {
                logError('Browser is not initialized');
                return res.json({ authenticated: false, message: 'Browser is not initialized', session });
            }

            if (!getAuthenticationStatus()) await checkAuthentication(browserContext);
            const isAuthenticated = getAuthenticationStatus();
            logInfo(`Auth status: ${isAuthenticated ? 'active' : 'authentication required'}`);
            res.json({
                authenticated: isAuthenticated,
                message: isAuthenticated ? 'Authentication is active' : 'Authentication required',
                session
            });
        } catch (error) {
            logError('Error checking auth status', error);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    router.post('/chats', async (req, res) => {
        try {
            const { name, model } = req.body;
            const resolvedModel = resolveRequestedModel(model, DEFAULT_MODEL, getAvailableModelsFromFile());
            if (!resolvedModel.model) {
                logWarn(`[model-resolve] unsupported ${JSON.stringify({ requested: model, reason: resolvedModel.reason, endpoint: '/api/chats' })}`);
                return res.status(400).json({ error: { message: `Model "${model}" is not supported by this proxy.`, type: 'invalid_request_error', code: 'model_not_supported' } });
            }
            const chatModel = resolvedModel.model;
            logInfo(`Creating new chat${name ? ` with name: ${name}` : ''}, model: ${chatModel}`);
            // Same contract as the completion route: Stop ends a captcha wait and the tab goes back to the pool. This
            // endpoint is non-stream, so it waits CAPTCHA_WAIT_NONSTREAM_MS, not 5 minutes.
            const signal = clientAbortSignal(res);
            const result = await createChatV2(chatModel, name || 'New chat', 0, 't2t', null, false, false, {
                signal,
                captchaWaitMs: CAPTCHA_WAIT_NONSTREAM_MS
            });
            if (result.aborted || signal.aborted) {
                logInfo('Client disconnected while creating a chat; nothing further to send');
                return res.end();
            }
            if (result.error) {
                logError(`Error creating chat: ${result.error}`);
                return res.status(errorResponseStatus(result)).json({ error: result.error });
            }
            logInfo(`Created new chat v2 with ID: ${result.chatId}`);
            res.json({ chatId: result.chatId, success: true });
        } catch (error) {
            logError('Error creating chat', error);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    router.get('/chat/completions', (req, res) => {
        res.status(405).json({
            error: 'Method not supported',
            message: 'Use POST /api/chat/completions'
        });
    });

    router.post('/chat/completions', async (req, res) => {
        try {
            const { messages, model, stream, tools, functions, tool_choice, chatId } = req.body;
            // Watch for "stop" from the start: attachment uploads take a while.
            const signal = clientAbortSignal(res);
            const reasoningOptions = reasoningOptionsFromEffort(req.body?.reasoning_effort);
            if (reasoningOptions.reasoningMode) {
                logInfo(`Reasoning effort '${reasoningOptions.reasoningEffort}' -> Qwen mode '${reasoningOptions.reasoningMode}'`);
            }
            const snakeCaseChatId = normalizeIdValue(req.body?.chat_id);
            const explicitChatId = normalizeIdValue(chatId) || snakeCaseChatId;
            const explicitParentId = extractParentHint(req);
            const conversationHint = extractConversationHint(req);
            const conversationScope = conversationHint ? `conversation:${conversationHint}` : null;
            const forceNewChat = shouldForceNewChat(req);
            logInfo(`Received OpenAI-compatible request ${stream ? ' (stream)' : ''}`);

            if (!messages || !Array.isArray(messages) || messages.length === 0) {
                logError('Request without messages');
                return res.status(400).json({ error: 'Messages not specified' });
            }

            const isMeta = isOpenWebUiMetaRequest(messages);

            // Extract system message and tool config before session planning
            const systemMessage = extractSystemMessage(messages);
            const { combinedTools } = buildCombinedTools(tools, functions, tool_choice);

            const hasTools = Array.isArray(combinedTools) && combinedTools.length > 0;

            const forcedTool = forcedToolName(tool_choice);
            if (forcedTool && (!hasTools
                || ![...toolNames(combinedTools)].some(name => normalizeToolName(name) === normalizeToolName(forcedTool)))) {
                return res.status(400).json({ error: { message: `tool_choice names an undeclared tool: "${forcedTool}"`, type: 'invalid_request_error' } });
            }

            const realExplicitChatId = resolveQwenChatId(explicitChatId);
            const convId = conversationHint || (explicitChatId && explicitChatId.startsWith('chat_') ? explicitChatId : '');
            const clientKey = getSessionKey(req);

            let effectiveChatId = explicitChatId;
            let effectiveParentId = explicitParentId;
            let sessionPlan = null;
            let isContinueOrFork = false;
            let keepChat = false;

            if (USE_RESPONSE_ID_PARENT) {
                // Hash the RESOLVED model: alias <-> canonical or omitted <-> explicit-default between turns must not
                // look like a model switch (which would start a new chat). Unresolvable names keep the raw value.
                const planModel = resolveRequestedModel(model, DEFAULT_MODEL, getAvailableModelsFromFile()).model
                    || (typeof model === 'string' ? model : '');
                sessionPlan = sessionStore.plan({
                    messages,
                    tools: combinedTools,
                    chatType: 't2t',
                    explicitChatId: realExplicitChatId,
                    explicitParentId,
                    convId,
                    clientKey,
                    forceNewChat,
                    isMeta,
                    enabled: USE_RESPONSE_ID_PARENT,
                    allowFork: SESSION_FORK_ON_REWIND,
                    allowUnscoped: SESSION_ALLOW_UNSCOPED,
                    allowAssistantDelta: SESSION_ASSISTANT_DELTA,
                    verifyAssistantText: SESSION_VERIFY_ASSISTANT_TEXT,
                    verifyExplicitHistory: SESSION_VERIFY_EXPLICIT_HISTORY,
                    model: planModel
                });
                isContinueOrFork = (sessionPlan.kind === 'continue' || sessionPlan.kind === 'fork')
                    && Boolean(sessionPlan.chatId)
                    && Boolean(sessionPlan.parentId);
                if (!isContinueOrFork && !isMeta && sessionPlan.diag) {
                    // Hash-sensitivity diagnostics: where the client's history stopped matching, so a silently
                    // unusable session (reformatted turn, injected reminder) is visible in the log.
                    logInfo(`[session] new chat reason=${sessionPlan.reason} diag=${JSON.stringify(sessionPlan.diag)}`);
                } else if (isContinueOrFork && sessionPlan.relaxed) {
                    logInfo(`[session] continued despite a changed assistant turn (legacy SESSION_VERIFY_ASSISTANT_TEXT=false, single candidate) chat=${String(sessionPlan.chatId).slice(0, 8)}`);
                }
                if (isContinueOrFork) {
                    effectiveChatId = sessionPlan.chatId;
                    effectiveParentId = sessionPlan.parentId;
                    sessionStore.beginTurn(sessionPlan);
                } else {
                    effectiveChatId = sessionPlan.precreatedChat ? sessionPlan.chatId : null;
                    effectiveParentId = null;
                }
                keepChat = !isMeta && (Boolean(realExplicitChatId) || USE_RESPONSE_ID_PARENT);
            } else {
                // Legacy session restoration (when USE_RESPONSE_ID_PARENT is explicitly disabled)
                if (forceNewChat && !explicitChatId && !isMeta) {
                    effectiveChatId = `chat_${crypto.randomBytes(8).toString('hex')}`;
                    effectiveParentId = null;
                    logInfo(`Explicitly requested new chat (newChat/resetChat): ${effectiveChatId}`);
                }

                if (!effectiveChatId && !isMeta) {
                    if (conversationHint) {
                        const scopedSession = forceNewChat ? null : getSavedChatId(req, conversationScope);
                        if (scopedSession?.chatId) {
                            effectiveChatId = scopedSession.chatId;
                            if (!effectiveParentId && scopedSession.parentId) {
                                effectiveParentId = scopedSession.parentId;
                            }
                            logInfo(`Restored scoped chatId from session: ${effectiveChatId}`);
                        } else {
                            effectiveChatId = buildInternalChatIdFromHint(conversationHint);
                            logInfo(`Using client conversation-id key: ${effectiveChatId}`);
                        }
                    } else if (ALLOW_UNSCOPED_SESSION_CHAT_RESTORE) {
                        const savedSession = forceNewChat ? null : getSavedChatId(req);
                        if (savedSession?.chatId) {
                            effectiveChatId = savedSession.chatId;
                            if (!effectiveParentId && savedSession.parentId) {
                                effectiveParentId = savedSession.parentId;
                            }
                            logInfo(`Restored chatId from session: ${effectiveChatId}`);
                        }

                        if (!effectiveChatId) {
                            const generatedId = generateChatIdFromHistory(messages);
                            if (generatedId) {
                                effectiveChatId = generatedId;
                                logInfo(`Created new chatId for session: ${effectiveChatId}`);
                            }
                        }
                    } else {
                        logDebug('chatId/conversation_id not provided, unscoped session fallback disabled');
                    }
                }

                // A prompt carrying the whole transcript needs no Qwen-side memory:
                // reusing a chat would duplicate the context on every turn.
                const selfContained = hasTools || hasOpenAIToolState(messages);
                if (selfContained && !explicitChatId) {
                    effectiveChatId = null;
                    effectiveParentId = null;
                }
                // Only chats that a later turn continues survive the cleanup.
                keepChat = !isMeta && Boolean(explicitChatId
                    ? !explicitChatId.startsWith('chat_')
                    : effectiveChatId && (conversationScope || ALLOW_UNSCOPED_SESSION_CHAT_RESTORE));
            }

            try {
            // Upload OpenAI image_url / file parts to Qwen OSS and move them into
            // messages[].files - the shape Qwen Web actually understands.
            // When creating a brand-new Qwen chat (e.g. stateless or tool-calling
            // requests), include attachments from earlier history turns too.
            let imageFiles = [];
            let imageFileEntries = [];
            let attachmentTokenObj = null;
            const isNewQwenChat = isMeta || !resolveQwenChatId(effectiveChatId) || (USE_RESPONSE_ID_PARENT && !effectiveParentId);
            // Continuing a Qwen chat uploads only this turn. Keep the untouched
            // input so a retry that must switch chats can re-attach everything.
            const originalMessages = isNewQwenChat ? null : cloneMessages(messages);
            let deltaMessages = null;
            if (isContinueOrFork) {
                deltaMessages = cloneMessages(messages.slice(sessionPlan.baseN));
                const preparedImages = await prepareOpenAIImages(deltaMessages, { includeHistory: true, signal });
                if (preparedImages.aborted || signal.aborted) {
                    sessionStore.fail(sessionPlan, 'client_aborted', { sentToQwen: false });
                    logInfo('Client disconnected during attachment upload; nothing sent to Qwen');
                    return res.end();
                }
                if (preparedImages.error) {
                    sessionStore.fail(sessionPlan, preparedImages.error, { sentToQwen: false });
                    return res.status(400).json({ error: { message: preparedImages.error, type: 'invalid_request_error' } });
                }
                imageFiles = preparedImages.files || [];
                imageFileEntries = preparedImages.fileEntries || [];
                attachmentTokenObj = preparedImages.tokenObj || null;
                if (imageFiles.length) logInfo(`Prepared ${imageFiles.length} delta attachment(s) for Qwen`);
            } else if (Array.isArray(messages)) {
                const preparedImages = await prepareOpenAIImages(messages, { includeHistory: isNewQwenChat, signal });
                if (preparedImages.aborted || signal.aborted) {
                    logInfo('Client disconnected during attachment upload; nothing sent to Qwen');
                    return res.end();
                }
                if (preparedImages.error) {
                    return res.status(400).json({ error: { message: preparedImages.error, type: 'invalid_request_error' } });
                }
                imageFiles = preparedImages.files || [];
                imageFileEntries = preparedImages.fileEntries || [];
                attachmentTokenObj = preparedImages.tokenObj || null;
                if (imageFiles.length) logInfo(`Prepared ${imageFiles.length} attachment(s) for Qwen`);
            }

            // When tools are present, keep conversation turns in `messageContent` and
            // move all system instructions, `# Tool Use` schemas/rules, and reminders
            // into `payload.system_message` via splitQwenToolPrompt().
            const splitHistory = Boolean(SPLIT_HISTORY_USER_MESSAGE && isNewQwenChat && !effectiveParentId);
            let messageContent;
            let historyMessage = null;
            let historyFiles = [];
            let files = imageFiles;
            let toolAwareSystemMessage = null;
            if (isContinueOrFork) {
                const deltaBuilt = buildContinuationDeltaPrompt(messages, sessionPlan.baseN, {
                    deltaMessages,
                    tools: combinedTools,
                    toolChoice: tool_choice
                });
                messageContent = deltaBuilt.messageContent;
                const deltaClientFiles = hasTools
                    ? []
                    : deltaMessages.filter(m => m?.role === 'user').flatMap(m => m.files || []);
                const uniqueDeltaClientFiles = [...new Map(deltaClientFiles.map(f => [f?.id || f?.url || f, f])).values()];
                files = [...uniqueDeltaClientFiles, ...imageFiles];
                if (!messageContent && files.length === 0) {
                    sessionStore.fail(sessionPlan, 'empty_delta', { sentToQwen: false });
                    logError('No user messages in request');
                    return res.status(400).json({ error: 'No user messages in request' });
                }
                toolAwareSystemMessage = hasTools
                    ? splitQwenToolPrompt(messages.filter(isSystemRole), combinedTools, tool_choice).systemMessage
                    : systemMessage;
                logInfo(`[session] ${sessionPlan.kind} chat=${effectiveChatId.slice(0, 8)} parent=${effectiveParentId.slice(0, 8)} baseN=${sessionPlan.baseN}/${messages.length} reason=${sessionPlan.reason}`);
            } else if (hasTools) {
                const split = splitQwenToolPrompt(messages, combinedTools, tool_choice, { splitHistory });
                if (!split.messageContent && files.length === 0) {
                    logError('No user messages in request');
                    return res.status(400).json({ error: 'No user messages in request' });
                }
                const splitOutcome = splitHistory
                    ? assembleSplitHistoryOutcome(messages, imageFileEntries, imageFiles, { includeClientFiles: false, twoTurn: split })
                    : { used: false, historyMessage: null, historyFiles: [], files: imageFiles };
                messageContent = splitOutcome.used ? splitOutcome.messageContent : split.messageContent;
                historyMessage = splitOutcome.historyMessage;
                historyFiles = splitOutcome.historyFiles;
                files = splitOutcome.files;
                toolAwareSystemMessage = split.systemMessage;
                logInfo('Tool instructions placed in system_message via splitQwenToolPrompt (tool_call fence format)');
            } else {
                // A brand-new Qwen chat has no memory: send the whole history.
                const historyChatId = resolveQwenChatId(effectiveChatId);
                const preparedInput = prepareOpenAIMessageInput(messages, combinedTools, historyChatId);

                if (preparedInput.missingUser) {
                    logError('No user messages in request');
                    return res.status(400).json({ error: 'No user messages in request' });
                }
                const combinedFiles = [...(preparedInput.files || []), ...imageFiles];
                if (splitHistory && preparedInput.folded) {
                    const splitOutcome = assembleSplitHistoryOutcome(messages, imageFileEntries, combinedFiles, { includeClientFiles: true, toolFormat: 'text' });
                    if (splitOutcome.used) {
                        messageContent = splitOutcome.messageContent;
                        historyMessage = splitOutcome.historyMessage;
                        historyFiles = splitOutcome.historyFiles;
                        files = splitOutcome.files;
                    } else {
                        messageContent = preparedInput.messageContent;
                        files = combinedFiles;
                    }
                } else {
                    messageContent = preparedInput.messageContent;
                    files = combinedFiles;
                }
                if (preparedInput.folded) {
                    logInfo('OpenAI/Hermes transcript folded into user message for context/tool-result preservation');
                }
                toolAwareSystemMessage = systemMessage;

                // Images already moved to files[]; Qwen requires string content.
                if (Array.isArray(messageContent)) {
                    messageContent = stringifyOpenAIContent(messageContent);
                }
            }
            if (!isContinueOrFork && sessionPlan) {
                logInfo(`[session] new reason=${sessionPlan.reason} msgs=${messages.length}`);
            }
            if (historyMessage) {
                logInfo(`[history-split] history_chars=${historyMessage.length} current_chars=${String(messageContent || '').length} history_files=${historyFiles.length} current_files=${files.length}`);
            }

            // Fresh-chat retries (captcha / CHAT_IN_PROGRESS / stream timeout) start a
            // new Qwen chat with no memory, so resend a self-contained transcript.
            // Tool routes already folded conversation turns into messageContent via splitQwenToolPrompt.
            const freshChatMessage = hasTools ? messageContent : (historyMessage ? messageContent : buildStatelessTranscript(messages));
            const freshHistoryMessage = historyMessage;
            const freshHistoryFiles = historyFiles;
            const prepareFreshChat = originalMessages
                ? () => buildFreshChatInput(originalMessages, { tools: combinedTools, toolChoice: tool_choice, signal })
                : null;

            // qwenTools: tool schemas live in payload.system_message; Qwen Web cannot parse payload.tools
            const qwenTools = null;

            if (systemMessage) {
                logInfo(`Client system message: ${systemMessage.substring(0, 80)}${systemMessage.length > 80 ? '...' : ''}`);
            }
            if (hasTools && toolAwareSystemMessage) {
                logInfo(`[tool-system] chars=${toolAwareSystemMessage.length}`);
            }

            if (isMeta) {
                effectiveChatId = null;
                effectiveParentId = null;
                logDebug('OpenWebUI meta-request: using separate chat (no history link)');
            }

            let resolvedModel = resolveRequestedModel(model, DEFAULT_MODEL, getAvailableModelsFromFile());
            if (!resolvedModel.model && FALLBACK_UNKNOWN_MODEL) {
                // Opt-in: auxiliary requests (titles, summaries) often carry a model name this proxy does not serve.
                const fallback = resolveRequestedModel(DEFAULT_MODEL, DEFAULT_MODEL, getAvailableModelsFromFile());
                if (fallback.model) {
                    logWarn(`[model-resolve] unsupported ${JSON.stringify({ requested: model, reason: resolvedModel.reason, fallback: fallback.model })} -> FALLBACK_UNKNOWN_MODEL`);
                    resolvedModel = { ...fallback, requested: model, reason: 'fallback-unknown-model' };
                }
            }
            if (!resolvedModel.model) {
                if (sessionPlan) sessionStore.fail(sessionPlan, 'unsupported_model', { sentToQwen: false });
                logWarn(`[model-resolve] unsupported ${JSON.stringify({ requested: model, reason: resolvedModel.reason, endpoint: '/api/chat/completions' })}`);
                return res.status(400).json({ error: { message: `Model "${model}" is not supported by this proxy.`, type: 'invalid_request_error', code: 'model_not_supported' } });
            }
            const mappedModel = resolvedModel.model;
            if (resolvedModel.requested && resolvedModel.requested !== mappedModel) {
                logInfo(`[model-resolve] ${JSON.stringify({ requested: resolvedModel.requested, mapped: mappedModel, reason: resolvedModel.reason, endpoint: '/api/chat/completions' })}`);
            } else {
                logDebug(`[model-resolve] ${JSON.stringify({ requested: resolvedModel.requested, mapped: mappedModel, reason: resolvedModel.reason, endpoint: '/api/chat/completions' })}`);
            }
            logInfo(`Using model: ${mappedModel}`);

            // Log full message history
            logInfo(`History contains ${messages.length} messages: ${messages.map(m => m.role).join(', ')}`);
            if (effectiveChatId) {
                logInfo(`Using chatId: ${effectiveChatId}, parentId: ${effectiveParentId || 'null'}`);
            }

            // Always log the prompt size (the only way to learn Qwen's real input ceiling from the
            // logs); refuse early when MAX_PROMPT_CHARS is set and exceeded so the client gets
            // context_length_exceeded (and can compact) instead of an opaque failure after a long wait.
            const promptChars = (typeof messageContent === 'string' ? messageContent.length : 0)
                + (typeof historyMessage === 'string' ? historyMessage.length : 0)
                + (typeof toolAwareSystemMessage === 'string' ? toolAwareSystemMessage.length : 0);
            logInfo(`[prompt-size] chars=${promptChars}${MAX_PROMPT_CHARS ? ` limit=${MAX_PROMPT_CHARS}` : ''}`);
            if (MAX_PROMPT_CHARS > 0 && promptChars > MAX_PROMPT_CHARS) {
                if (sessionPlan) sessionStore.fail(sessionPlan, 'context_length_exceeded', { sentToQwen: false });
                logWarn(`[prompt-size] rejected: ${promptChars} chars > MAX_PROMPT_CHARS=${MAX_PROMPT_CHARS}`);
                return res.status(400).json({ error: { message: `Prompt is ${promptChars} characters, above this proxy's limit of ${MAX_PROMPT_CHARS}. Compact or shorten the conversation.`, type: 'invalid_request_error', code: 'context_length_exceeded' } });
            }

            // Set once the store accepted this turn: a later failure (e.g. writing the SSE stream throws) must
            // not drop a session that already advanced to the new responseId.
            let turnCommitted = false;
            // Set once finalizeTurn has settled the session in the store (kept or dropped). The catch below must
            // not re-fail a session that finalizeTurn deliberately retained (abort/401/429) when writing the
            // error to the client throws synchronously.
            let turnFinalized = false;

            const finalizeTurn = (result, { assistantContent = '', toolCalls = null, failedReason = null } = {}) => {
                // Ownership follows the chat the turn REALLY ran in, not whether the request carried a chat_id:
                // a fresh-chat retry or a restart fallback runs in a proxy-created chat.
                const own = turnChatOwnership({ explicitChatId: realExplicitChatId, result, plan: sessionPlan });
                const failed = Boolean(failedReason) || Boolean(result?.error);
                if (failed) {
                    // Failures that left the chat untouched (client abort, 401, 429/quota) keep the session; the
                    // cleanup must then keep the chat too, or the next plan() continues into a deleted chat.
                    if (sessionPlan) sessionStore.fail(sessionPlan, failedReason || result?.error, { sentToQwen: own.sentToQwen });
                    turnFinalized = true;
                    if (!own.retained) forgetSessionChat(req, conversationScope);
                    const effResult = failedReason && !result?.error ? { ...result, error: failedReason } : result;
                    cleanupEphemeralChat(effResult, {
                        explicitChatId,
                        effectiveChatId,
                        isMeta,
                        model: mappedModel,
                        keepChat: own.keepOnFailure
                    });
                    return { survived: false, effectiveKeepChat: false };
                }
                let committed = false;
                if (sessionPlan && !isMeta) {
                    const c = sessionStore.commit(sessionPlan, {
                        chatId: result.chatId,
                        responseId: result.response_id,
                        assistantContent,
                        toolCalls,
                        proxyCreated: !own.usedClientChat,
                        hadExplicitChatId: own.usedClientChat
                    });
                    committed = Boolean(c?.committed);
                    turnCommitted = committed;
                    turnFinalized = true;
                    if (!committed) {
                        logWarn(`[session] skip commit (${c?.reason || 'missing_response_id'}): next turn will start new chat`);
                    }
                }
                const effectiveKeepChat = keepChat && (own.usedClientChat || !sessionPlan || committed);
                cleanupEphemeralChat(result, { explicitChatId, effectiveChatId, isMeta, model: mappedModel, keepChat: effectiveKeepChat });
                // The legacy IP+UA map is only read when USE_RESPONSE_ID_PARENT is off.
                if (!USE_RESPONSE_ID_PARENT && effectiveKeepChat && result.chatId && shouldPersistSessionContext(conversationScope)) {
                    saveChatIdForSession(req, result.chatId, result.parentId, conversationScope);
                }
                return {
                    survived: chatIdSurvivesCleanup(result, { keepChat: effectiveKeepChat, isMeta }),
                    effectiveKeepChat
                };
            };

            // A continued/forked turn only SENDS system + delta, but the model still reads the whole
            // conversation. An empty promptText makes normalizeUsage() estimate from `messages` + tools, so
            // prompt_tokens keeps growing with the conversation (the client's context meter / compaction)
            // when upstream does not report input_tokens.
            const usageContext = {
                promptText: isContinueOrFork ? '' : [toolAwareSystemMessage, historyMessage, messageContent]
                    .filter(part => typeof part === 'string' && part.length > 0)
                    .join('\n\n'),
                messages,
                tools: combinedTools
            };

            if (stream) {
                res.setHeader('Content-Type', 'text/event-stream');
                res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
                res.setHeader('Pragma', 'no-cache');
                res.setHeader('Expires', '0');
                res.setHeader('Connection', 'keep-alive');
                res.setHeader('X-Accel-Buffering', 'no');
                res.setHeader('Transfer-Encoding', 'chunked');

                const writeSse = (payload) => {
                    res.write('data: ' + JSON.stringify(payload) + '\n\n');
                };
                const writeReasoningChunk = (text) => writeSse({
                    id: 'chatcmpl-stream',
                    object: 'chat.completion.chunk',
                    created: Math.floor(Date.now() / 1000),
                    model: mappedModel || DEFAULT_MODEL,
                    choices: [
                        { index: 0, delta: { reasoning_content: text }, finish_reason: null }
                    ]
                });

                startSseHeartbeat(res);

                let hasStreamedChunks = false;
                let streamedContent = '';
                let streamedReasoning = '';
                try {
                    const qwenChatId = resolveQwenChatId(effectiveChatId);

                    let hasStreamedReasoning = false;
                    const reasoningCallback = (text) => {
                        hasStreamedReasoning = true;
                        streamedReasoning += text;
                        writeReasoningChunk(text);
                    };

                    // Setup streaming callback if stream=true
                    let streamingCallback = null;
                    const captureToolCalls = Array.isArray(combinedTools) && combinedTools.length > 0 && tool_choice !== 'none';
                    if (stream && !captureToolCalls) {
                        streamingCallback = (chunk) => {
                            hasStreamedChunks = true;
                            streamedContent += chunk;
                            writeSse({
                                id: 'chatcmpl-stream',
                                object: 'chat.completion.chunk',
                                created: Math.floor(Date.now() / 1000),
                                model: mappedModel || DEFAULT_MODEL,
                                choices: [
                                    { index: 0, delta: { content: chunk }, finish_reason: null }
                                ]
                            });
                        };
                    }

                    const result = await sendMessage(
                        messageContent,
                        mappedModel,
                        qwenChatId,
                        effectiveParentId,
                        files, // SUPPORT FILES
                        qwenTools,
                        tool_choice,
                        toolAwareSystemMessage,
                        't2t',
                        null,
                        true,
                        0,
                        streamingCallback,
                        {
                            ...reasoningOptions,
                            tokenObj: attachmentTokenObj,
                            onReasoning: reasoningCallback,
                            freshChatMessage,
                            freshHistoryMessage,
                            freshHistoryFiles,
                            historyMessage,
                            historyFiles,
                            prepareFreshChat,
                            // Tool routes need the whole answer for tool-call
                            // parsing: stream it through Node with an internal
                            // sink instead of one long page.evaluate.
                            collectOnly: captureToolCalls,
                            declaredTools: combinedTools,
                            signal,
                            keepChat,
                            // Captcha notice must reach the client immediately,
                            // but as an out-of-band chunk — never as delta.content,
                            // which clients would glue onto the model's answer.
                            onCaptcha: (text) => writeProxyNotice(writeSse, mappedModel || DEFAULT_MODEL, text, 'captcha')
                        }
                    );

                    let _captureCleanText = '';
                    let _captureDropped = [];
                    if (captureToolCalls && !result.error) {
                        const { calls: toolCalls, dropped, cleanText } = resolveToolCalls(result, combinedTools, tool_choice);
                        _captureCleanText = cleanText;
                        _captureDropped = dropped;
                        if (toolCalls.length > 0) {
                            if (dropped.length > 0) logWarn(`Tool call parse dropped: ${dropped.join('; ')}`);
                            const { survived } = finalizeTurn(result, { assistantContent: cleanText, toolCalls });
                            const reasoning = result?.choices?.[0]?.message?.reasoning_content || '';
                            writeToolCallsSse(res, mappedModel, result, toolCalls, cleanText, reasoning, {
                                skipReasoning: hasStreamedReasoning,
                                usageContext,
                                survived
                            });
                            return;
                        }
                        if (dropped.length > 0) logWarn(`Tool calls dropped with no usable calls: ${dropped.join('; ')}`);
                    }
                    if (!hasStreamedReasoning && result?.choices?.[0]?.message?.reasoning_content) {
                        writeReasoningChunk(result.choices[0].message.reasoning_content);
                        hasStreamedReasoning = true;
                        streamedReasoning = result.choices[0].message.reasoning_content;
                    }

                    const missingRequiredTool = !result.error && captureToolCalls && (toolChoiceRequiresCall(tool_choice)
                        || (_captureDropped.length > 0 && (!_captureCleanText || _captureDropped.some(isToolChoiceViolation) || _captureDropped.some(isHallucinatedToolResultDrop))));

                    let survived = false;
                    if (result.error) {
                        finalizeTurn(result, { failedReason: result.error });
                        writeProxyError(writeSse, mappedModel || DEFAULT_MODEL, `Error: ${result.error}`, hasStreamedChunks || Boolean(result.quotaLimited), errorTypeForResult(result), errorCodeForResult(result));
                    } else if (missingRequiredTool) {
                        // The success path above returned, so no valid tool call survived the retry:
                        //  - tool_choice "required"/named demands a call and prose does not satisfy it
                        //    (an agent that gets text here stops without doing the work);
                        //  - or tool-call blocks were broken/rejected and no prose remains.
                        // Never dump raw ```tool_call fences to the client as finish_reason:"stop".
                        const missingMsg = describeMissingToolCall(_captureDropped, tool_choice);
                        finalizeTurn(result, { failedReason: missingMsg });
                        writeProxyError(writeSse, mappedModel || DEFAULT_MODEL, missingMsg, hasStreamedChunks);
                    } else {
                        const finalAssistantText = captureToolCalls && _captureCleanText
                            ? _captureCleanText
                            : (result?.choices?.[0]?.message?.content || streamedContent || '');
                        ({ survived } = finalizeTurn(result, { assistantContent: finalAssistantText }));

                        if (!hasStreamedChunks && result.choices && result.choices[0] && result.choices[0].message && result.choices[0].message.content) {
                            // Qwen returned JSON/normal response instead of SSE - send final as single chunk
                            // When captureToolCalls is active, use cleanText (fence blocks stripped)
                            // rather than raw content which includes the visible fence block.
                            const content = captureToolCalls && _captureCleanText
                                ? _captureCleanText
                                : result.choices[0].message.content;
                            logDebug(`JSON response content length: ${content.length}`);
                            if (typeof streamingCallback === 'function') {
                                streamingCallback(content);
                            } else {
                                streamedContent += content;
                                writeSse({
                                    id: 'chatcmpl-stream',
                                    object: 'chat.completion.chunk',
                                    created: Math.floor(Date.now() / 1000),
                                    model: mappedModel || DEFAULT_MODEL,
                                    choices: [
                                        { index: 0, delta: { content }, finish_reason: null }
                                    ]
                                });
                            }
                        } else {
                            logDebug(`Result structure: ${JSON.stringify(Object.keys(result))}`);
                        }
                    }
                    // Chunks were already sent via streamingCallback, don't duplicate!

                    const usage = normalizeUsage(result?.usage, {
                        ...usageContext,
                        completionText: result?.choices?.[0]?.message?.content || streamedContent,
                        reasoningText: result?.choices?.[0]?.message?.reasoning_content || streamedReasoning
                    });
                    writeSse({
                        id: 'chatcmpl-stream',
                        object: 'chat.completion.chunk',
                        created: Math.floor(Date.now() / 1000),
                        model: mappedModel || DEFAULT_MODEL,
                        choices: [
                            { index: 0, delta: {}, finish_reason: finishReasonFor(result) }
                        ],
                        usage,
                        ...(survived ? {
                            x_qwen_chat_id: result.chatId,
                            x_qwen_parent_id: result.parentId || result.response_id || null,
                            response_id: result.response_id || result.parentId || null
                        } : {})
                    });
                    res.write('data: [DONE]\n\n');
                    res.end();

                } catch (error) {
                    if (sessionPlan && !turnCommitted && !turnFinalized) sessionStore.fail(sessionPlan, error?.message || 'stream_error', { sentToQwen: true });
                    logError('Error handling streaming request', error);
                    writeProxyError(writeSse, mappedModel || DEFAULT_MODEL, 'Internal server error', hasStreamedChunks);
                    writeSse({
                        id: 'chatcmpl-stream',
                        object: 'chat.completion.chunk',
                        created: Math.floor(Date.now() / 1000),
                        model: mappedModel || DEFAULT_MODEL,
                        choices: [
                            { index: 0, delta: {}, finish_reason: 'stop' }
                        ]
                    });
                    res.write('data: [DONE]\n\n');
                    res.end();
                }
            } else {
                const qwenChatId = resolveQwenChatId(effectiveChatId);
                const result = await sendMessage(messageContent, mappedModel, qwenChatId, effectiveParentId, files, qwenTools, tool_choice, toolAwareSystemMessage, 't2t', null, true, 0, null, { ...reasoningOptions, tokenObj: attachmentTokenObj, declaredTools: combinedTools, freshChatMessage, freshHistoryMessage, freshHistoryFiles, historyMessage, historyFiles, prepareFreshChat, signal, keepChat });

                if (result.error) {
                    finalizeTurn(result, { failedReason: result.error });
                    const { status, body } = nonStreamErrorBody(result);
                    return res.status(status).json(body);
                }

                const { calls: toolCalls, dropped, cleanText: toolCleanText } = resolveToolCalls(result, combinedTools, tool_choice);
                if (toolCalls.length > 0) {
                    if (dropped.length > 0) logWarn(`Tool call parse dropped: ${dropped.join('; ')}`);
                    const { effectiveKeepChat } = finalizeTurn(result, { assistantContent: toolCleanText, toolCalls });
                    const reasoning = result?.choices?.[0]?.message?.reasoning_content || '';
                    return res.json(withoutDoomedChatIds(
                        buildOpenAIToolResponse(result, mappedModel, toolCalls, toolCleanText, reasoning, usageContext),
                        result,
                        { keepChat: effectiveKeepChat, isMeta }
                    ));
                }
                if (dropped.length > 0) logWarn(`Tool calls dropped with no usable calls: ${dropped.join('; ')}`);
                const toolCallEnforced = Array.isArray(combinedTools) && combinedTools.length > 0 && tool_choice !== 'none';
                if (toolCallEnforced && (toolChoiceRequiresCall(tool_choice)
                    || (dropped.length > 0 && (!toolCleanText || dropped.some(isToolChoiceViolation) || dropped.some(isHallucinatedToolResultDrop))))) {
                    // No valid call survived (the success path above returned). A required/named
                    // tool_choice is not satisfied by prose: report it instead of a fake "stop".
                    const missingMsg = describeMissingToolCall(dropped, tool_choice);
                    finalizeTurn(result, { failedReason: missingMsg });
                    return res.status(502).json({
                        error: { message: missingMsg, type: 'server_error' }
                    });
                }

                const finalContent = (Array.isArray(combinedTools) && combinedTools.length > 0 && tool_choice !== 'none' && toolCleanText)
                    ? toolCleanText
                    : (result.choices?.[0]?.message?.content || "");
                const { effectiveKeepChat } = finalizeTurn(result, { assistantContent: finalContent });
                const finalReasoning = result.choices?.[0]?.message?.reasoning_content || '';
                const openaiResponse = {
                    id: result.id || "chatcmpl-" + Date.now(),
                    object: "chat.completion",
                    created: Math.floor(Date.now() / 1000),
                    model: result.model || mappedModel || DEFAULT_MODEL,
                    // The cleaned text, not the raw upstream one: the session commit, the saved history and the
                    // client must all hold the same answer (a dropped tool-call fence must not reach the client).
                    choices: cleanedCompletionChoices(result, finalContent, finalReasoning),
                    usage: normalizeUsage(result.usage, {
                        ...usageContext,
                        completionText: finalContent,
                        reasoningText: finalReasoning
                    }),
                    chatId: result.chatId,
                    parentId: result.parentId || result.response_id || null,
                    response_id: result.response_id || result.parentId || null,
                    x_qwen_chat_id: result.chatId,
                    x_qwen_parent_id: result.parentId || result.response_id || null
                };

                // Save chat history
                if (result.chatId) {
                    try {
                        const currentChat = loadHistory(result.chatId);
                        const responseMessage = {
                            role: 'assistant',
                            content: openaiResponse.choices[0].message.content
                        };
                        const updatedMessages = messages.concat([responseMessage]);
                        saveHistory(result.chatId, { ...currentChat, messages: updatedMessages });
                    } catch (e) {
                        logDebug(`Failed to save history: ${e.message}`);
                    }
                }

                res.json(withoutDoomedChatIds(openaiResponse, result, { keepChat: effectiveKeepChat, isMeta }));
            }
            } finally {
                if (sessionPlan) sessionStore.endTurn(sessionPlan);
            }
        } catch (error) {
            logError('Error processing request', error);
            res.status(500).json({ error: { message: 'Internal server error', type: "server_error" } });
        }
    });

    // NOTE: there is no separate /v1/chat/completions handler: router.use() above strips
    // the /v1 prefix, so every /api/v1/* request is served by /chat/completions (AGENTS.md #57).

    router.post('/files/getstsToken', async (req, res) => {
        try {
            logInfo(`Request for STS token: ${JSON.stringify(req.body)}`);
            const fileInfo = req.body;
            if (!fileInfo?.filename || !fileInfo?.filesize || !fileInfo?.filetype) {
                logError('Invalid file data');
                return res.status(400).json({ error: 'Invalid file data' });
            }
            res.json(await getStsToken(fileInfo));
        } catch (error) {
            logError('Error getting STS token', error);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    router.post('/files/upload', upload.single('file'), async (req, res) => {
        try {
            if (!req.file) { logError('File was not uploaded'); return res.status(400).json({ error: 'File was not uploaded' }); }
            logInfo(`File uploaded to server: ${req.file.originalname} (${req.file.size} bytes)`);

            const result = await uploadFileToQwen(req.file.path);

            try { fs.unlinkSync(req.file.path); } catch { /* file already removed or inaccessible */ }

            if (result.success) {
                logInfo(`File successfully uploaded to OSS: ${result.fileName}`);
                res.json({ success: true, file: { name: result.fileName, url: result.url, size: req.file.size, type: req.file.mimetype } });
            } else {
                logError(`Error uploading file to OSS: ${result.error}`);
                res.status(500).json({ error: 'Error uploading file' });
            }
        } catch (error) {
            logError('Error uploading file', error);
            if (req.file?.path) { try { fs.unlinkSync(req.file.path); } catch { /* ignore */ } }
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    // Endpoint for saving chat history (for Open WebUI): the same store the chat endpoints write to.
    router.post('/chats/:chatId/history', async (req, res) => {
        try {
            const { chatId } = req.params;
            const { messages } = req.body;

            logInfo(`Request to save history for chat: ${chatId}`);
            // loadHistory/saveHistory swallow a bad id, so refuse it here instead of reporting a save that never happened.
            if (!/^[a-zA-Z0-9_-]+$/.test(chatId || '')) return res.status(400).json({ error: 'Invalid chat id' });

            if (!messages || !Array.isArray(messages)) {
                logError('Message history not specified or invalid');
                return res.status(400).json({ error: 'Message history must be an array' });
            }

            const current = loadHistory(chatId);
            if (!saveHistory(chatId, { ...current, messages })) {
                return res.status(500).json({ success: false, error: 'Failed to save chat history' });
            }
            res.json({
                success: true,
                chatId: chatId,
                messagesCount: messages.length
            });
        } catch (error) {
            if (/Path traversal|Invalid chat/i.test(error.message || '')) {
                return res.status(400).json({ error: 'Invalid chat id' });
            }
            logError('Error saving chat history', error);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    // Endpoint for getting chat history (for Open WebUI)
    router.get('/chats/:chatId/history', async (req, res) => {
        try {
            const { chatId } = req.params;

            logInfo(`History request for chat: ${chatId}`);
            if (!/^[a-zA-Z0-9_-]+$/.test(chatId || '')) return res.status(400).json({ error: 'Invalid chat id' });

            const chat = loadHistory(chatId);
            res.json({
                success: true,
                chatId: chatId,
                messages: Array.isArray(chat.messages) ? chat.messages : []
            });
        } catch (error) {
            if (/Path traversal|Invalid chat/i.test(error.message || '')) {
                return res.status(400).json({ error: 'Invalid chat id' });
            }
            logError('Error getting chat history', error);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    // ============================================
    // IMAGE/VIDEO GENERATION ENDPOINTS QWEN CHAT / DASHSCOPE
    // ============================================

    function normalizeQwenAspectRatio(size, fallback = '16:9') {
        if (!size) return fallback;
        const value = String(size).trim();
        const ratioMap = {
            '1024x1024': '1:1',
            '512x512': '1:1',
            '768x768': '1:1',
            '960x960': '1:1',
            '1024x1792': '9:16',
            '1792x1024': '16:9',
            '1536x864': '16:9',
            '864x1536': '9:16'
        };
        if (ratioMap[value]) return ratioMap[value];
        if (/^\d+:\d+$/.test(value)) return value;
        return fallback;
    }

    function normalizeDashScopeSize(size) {
        const sizeMap = {
            '1024x1024': '1024*1024',
            '1024x1792': '1024*1792',
            '1792x1024': '1792*1024',
            '512x512': '512*512',
            '768x768': '768*768',
            '960x960': '960*960'
        };
        return sizeMap[size] || '1024*1024';
    }

    function buildOpenAiImageResponse({ imageUrl, prompt, model, raw, provider = 'qwen-chat' }) {
        return {
            created: Math.floor(Date.now() / 1000),
            watermark: FORGETMEAI_WATERMARK,
            provider,
            model,
            data: [{ url: imageUrl, revised_prompt: prompt }],
            raw
        };
    }

    function buildVideoResponse({ result, prompt, model, waitForCompletion }) {
        const videoUrl = result.video_url || extractMediaUrl(result, 'video');
        return {
            id: result.id || result.task_id || `video-${Date.now()}`,
            object: videoUrl ? 'video.generation' : 'video.generation.task',
            created: Math.floor(Date.now() / 1000),
            watermark: FORGETMEAI_WATERMARK,
            provider: 'qwen-chat',
            model,
            prompt,
            status: videoUrl ? 'completed' : (result.status || 'processing'),
            task_id: result.task_id || result.id || null,
            video_url: videoUrl || null,
            data: videoUrl ? [{ url: videoUrl }] : [],
            waitForCompletion,
            raw: result
        };
    }

    /**
     * POST /api/images/generations
     * By default generates images via Qwen Chat (`chatType: t2i`).
     * For legacy DashScope mode pass `provider: "dashscope"`.
     */
    router.post('/images/generations', async (req, res) => {
        // Client left (Stop / closed tab): stops the upstream request instead of waiting it out.
        const signal = clientAbortSignal(res);
        try {
            const { prompt, model, n, size, response_format, provider } = req.body;

            logInfo('Received image generation request');
            logDebug(`Prompt: ${prompt?.substring(0, 100)}${prompt?.length > 100 ? '...' : ''}`);

            if (!prompt) {
                return res.status(400).json({ error: 'Parameter "prompt" is required' });
            }

            if (provider === 'dashscope') {
                const apiKey = process.env.DASHSCOPE_API_KEY;
                if (!apiKey) {
                    return res.status(503).json({
                        error: 'DashScope image generation API is not configured',
                        message: 'Set the DASHSCOPE_API_KEY environment variable or use provider=qwen-chat'
                    });
                }

                let imageModel = model || 'qwen-image-plus';
                if (imageModel === 'dall-e-3' || imageModel === 'dall-e-2') imageModel = 'qwen-image-plus';
                const result = await generateImage(prompt, imageModel, {
                    n: n || 1,
                    size: normalizeDashScopeSize(size),
                    promptExtend: true,
                    watermark: false
                });

                if (result.error) {
                    logError(`DashScope generation error: ${result.error}`);
                    return res.status(500).json({ error: 'Image generation error', message: result.error });
                }

                return res.json(buildOpenAiImageResponse({
                    imageUrl: result.imageUrl,
                    prompt,
                    model: imageModel,
                    raw: result,
                    provider: 'dashscope'
                }));
            }

            // Same synced list as chat: a model Qwen no longer serves gets a
            // clean 400 here instead of failing upstream.
            const resolvedModel = resolveRequestedModel(model || CHAT_MEDIA_MODEL, DEFAULT_MODEL, getAvailableModelsFromFile());
            if (!resolvedModel.model) {
                logWarn(`[model-resolve] unsupported ${JSON.stringify({ requested: model || CHAT_MEDIA_MODEL, reason: resolvedModel.reason, endpoint: req.path })}`);
                return res.status(400).json({ error: { message: `Model "${model || CHAT_MEDIA_MODEL}" is not supported by this proxy.`, type: 'invalid_request_error', code: 'model_not_supported' } });
            }
            const chatModel = resolvedModel.model;
            const aspectRatio = normalizeQwenAspectRatio(size, req.body.aspect_ratio || '16:9');
            const result = await sendMessage(
                prompt,
                chatModel,
                null,
                null,
                null,
                null,
                null,
                null,
                't2i',
                aspectRatio,
                true,
                0,
                null,
                { signal }
            );
            if (result.aborted || signal.aborted) return res.end();

            if (result.error) {
                logError(`Qwen Chat image generation error: ${result.error}`);
                const { status, body } = mediaErrorBody(result, 'Image generation error via Qwen Chat');
                return res.status(status).json(body);
            }

            const replyText = String(result.choices?.[0]?.message?.content || '').trim();
            const imageUrl = pickImageUrl(extractMediaUrl(result, 'image'), replyText);
            if (!imageUrl) {
                // A refusal or any other text is not an image: say so instead of returning it as a URL.
                if (replyText) {
                    return res.status(422).json({
                        error: 'Qwen Chat did not generate an image',
                        message: replyText.length > 500 ? `${replyText.slice(0, 497)}...` : replyText,
                        type: 'invalid_request_error',
                        code: 'image_not_generated'
                    });
                }
                return res.status(502).json({
                    error: 'Qwen Chat did not return image URL',
                    raw: result
                });
            }

            logInfo(`Qwen Chat image generated: ${imageUrl}`);
            return res.json(buildOpenAiImageResponse({ imageUrl, prompt, model: chatModel, raw: result }));
        } catch (error) {
            logError('Error generating image', error);
            res.status(500).json({ error: 'Internal server error', message: error.message });
        }
    });

    /**
     * POST /api/videos/generations - Video generation via Qwen Chat (`chatType: t2v`).
     */
    router.post('/videos/generations', async (req, res) => {
        const signal = clientAbortSignal(res);
        try {
            const { prompt, model, size, wait, waitForCompletion } = req.body;
            const shouldWait = waitForCompletion ?? wait ?? true;

            logInfo('Received video generation request via Qwen Chat');
            logDebug(`Video prompt: ${prompt?.substring(0, 100)}${prompt?.length > 100 ? '...' : ''}`);

            if (!prompt) {
                return res.status(400).json({ error: 'Parameter "prompt" is required' });
            }

            // Same synced list as chat: a model Qwen no longer serves gets a
            // clean 400 here instead of failing upstream.
            const resolvedModel = resolveRequestedModel(model || CHAT_MEDIA_MODEL, DEFAULT_MODEL, getAvailableModelsFromFile());
            if (!resolvedModel.model) {
                logWarn(`[model-resolve] unsupported ${JSON.stringify({ requested: model || CHAT_MEDIA_MODEL, reason: resolvedModel.reason, endpoint: req.path })}`);
                return res.status(400).json({ error: { message: `Model "${model || CHAT_MEDIA_MODEL}" is not supported by this proxy.`, type: 'invalid_request_error', code: 'model_not_supported' } });
            }
            const chatModel = resolvedModel.model;
            const aspectRatio = normalizeQwenAspectRatio(size, req.body.aspect_ratio || '16:9');
            const result = await sendMessage(
                prompt,
                chatModel,
                null,
                null,
                null,
                null,
                null,
                null,
                't2v',
                aspectRatio,
                shouldWait,
                0,
                null,
                { signal }
            );
            if (result.aborted || signal.aborted) return res.end();

            if (result.error) {
                logError(`Qwen Chat video generation error: ${result.error}`);
                const { status, body } = mediaErrorBody(result, 'Video generation error via Qwen Chat');
                return res.status(status).json(body);
            }

            const response = buildVideoResponse({ result, prompt, model: chatModel, waitForCompletion: shouldWait });
            logInfo(response.video_url ? `Qwen Chat video generated: ${response.video_url}` : `Video task created: ${response.task_id}`);
            return res.json(response);
        } catch (error) {
            logError('Error generating video', error);
            res.status(500).json({ error: 'Internal server error', message: error.message });
        }
    });

    /**
     * GET /api/tasks/status/:taskId - Status of a long-running Qwen Chat task (video and other async jobs).
     */
    router.get('/tasks/status/:taskId', async (req, res) => {
        const signal = clientAbortSignal(res);
        try {
            const { taskId } = req.params;
            const wait = ['1', 'true', 'yes'].includes(String(req.query.wait || '').toLowerCase());
            if (!taskId) return res.status(400).json({ error: 'taskId is required' });

            const result = await pollQwenTaskStatus(taskId, wait, { signal });
            if (result.aborted || signal.aborted) return res.end();
            if (result.error && !result.data) {
                return res.status(500).json(result);
            }
            return res.json({ watermark: FORGETMEAI_WATERMARK, ...result });
        } catch (error) {
            logError('Error checking task status', error);
            res.status(500).json({ error: 'Internal server error', message: error.message });
        }
    });

    /**
     * GET /api/images/models - Models for image generation.
     */
    router.get('/images/models', async (req, res) => {
        try {
            const dashScopeModels = getAvailableImageModels();
            res.json({
                object: 'list',
                watermark: FORGETMEAI_WATERMARK,
                data: [
                    {
                        id: CHAT_MEDIA_MODEL,
                        object: 'model',
                        created: Date.now(),
                        owned_by: 'qwen-chat',
                        permission: [],
                        capability: 'qwen_chat_image_generation',
                        provider: 'qwen-chat'
                    },
                    ...dashScopeModels.map(model => ({
                        id: model,
                        object: 'model',
                        created: Date.now(),
                        owned_by: 'qwen',
                        permission: [],
                        capability: 'image_generation',
                        provider: 'dashscope'
                    }))
                ]
            });
        } catch (error) {
            logError('Error getting image model list', error);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    /**
     * GET /api/videos/models - Models for video generation via Qwen Chat.
     */
    router.get('/videos/models', async (req, res) => {
        res.json({
            object: 'list',
            watermark: FORGETMEAI_WATERMARK,
            data: [{
                id: CHAT_MEDIA_MODEL,
                object: 'model',
                created: Date.now(),
                owned_by: 'qwen-chat',
                permission: [],
                capability: 'qwen_chat_video_generation',
                provider: 'qwen-chat'
            }]
        });
    });

    /**
     * GET /api/images/status - Check image generation API status.
     */
    router.get('/images/status', async (req, res) => {
        try {
            const apiKey = process.env.DASHSCOPE_API_KEY;
            const dashScopeAvailable = await checkImageApiAvailability();
            const session = getSessionSyncStatus();
            const qwenChatAvailable = Boolean(getAuthToken()) || session.ok;

            res.json({
                watermark: FORGETMEAI_WATERMARK,
                qwenChat: {
                    available: qwenChatAvailable,
                    model: CHAT_MEDIA_MODEL,
                    message: qwenChatAvailable ? 'Qwen Chat image generation is available' : 'No active Qwen session'
                },
                dashscope: {
                    available: dashScopeAvailable,
                    apiKeyConfigured: !!apiKey,
                    message: dashScopeAvailable
                        ? 'DashScope image generation API is available'
                        : apiKey
                            ? 'DashScope API unavailable or invalid credentials'
                            : 'DASHSCOPE_API_KEY not configured'
                }
            });
        } catch (error) {
            logError('Error checking image API status', error);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    /**
     * GET /api/videos/status - Check Qwen Chat video generation readiness.
     */
    router.get('/videos/status', async (req, res) => {
        const session = getSessionSyncStatus();
        const available = Boolean(getAuthToken()) || session.ok;
        res.json({
            watermark: FORGETMEAI_WATERMARK,
            available,
            model: CHAT_MEDIA_MODEL,
            message: available ? 'Qwen Chat video generation is available' : 'No active Qwen session'
        });
    });

    export default router;
