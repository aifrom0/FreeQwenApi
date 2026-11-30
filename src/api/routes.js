import express from 'express';
import { sendMessage, getAllModels, getApiKeys, createChatV2, pollQwenTaskStatus, extractMediaUrl, pagePool, extractAuthToken, deleteChatV2, getAuthToken, getAvailableModelsFromFile } from './chat.js';
import { getAuthenticationStatus, getBrowserContext, ensureBrowserConnection } from '../browser/browser.js';
import { checkAuthentication } from '../browser/auth.js';
import { logInfo, logError, logDebug, logWarn } from '../logger/index.js';
import { resolveRequestedModel } from './modelMapping.js';
import { getStsToken, uploadFileToQwen, prepareOpenAIImages } from './fileUpload.js';
import { loadHistory, saveHistory } from './chatHistory.js';
import { generateImage, getAvailableImageModels, checkImageApiAvailability } from './imageGeneration.js';
import { MAX_FILE_SIZE, UPLOADS_DIR, DEFAULT_MODEL, STREAMING_CHUNK_DELAY, CHAT_MEDIA_MODEL, ALLOW_UNSCOPED_SESSION_CHAT_RESTORE, AUTO_DELETE_CHATS, DELETE_FAILED_CHATS } from '../config.js';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';

import { FORGETMEAI_WATERMARK } from '../utils/branding.js';
import { applySessionSync, getSessionSyncStatus } from './sessionSync.js';
import { reasoningOptionsFromEffort } from './reasoning.js';
import { parseToolCalls, mergeToolCalls, toolNames, toolRequiredParams, messagesToQwenPrompt, normalizeToolName, forcedToolName, enforceToolChoice } from './toolCalls.js';
import { normalizeUsage } from './usage.js';
import { errorResponseStatus, errorTypeForResult, nonStreamErrorBody, chatIdSurvivesCleanup as survivesCleanup } from './resilience.js';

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
function writeProxyError(writeSse, model, text, hasContent = false, errorType = 'server_error') {
    const message = String(text);
    writeProxyNotice(writeSse, model, message, 'error');
    writeSse({
        id: 'chatcmpl-stream',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: model || DEFAULT_MODEL,
        error: { message, type: errorType },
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

    const shouldDelete = AUTO_DELETE_CHATS || (DELETE_FAILED_CHATS && failed);
    if (!shouldDelete) {
        logDebug(`[chat-cleanup] skip ${JSON.stringify({ ...base, reason: 'mode_does_not_apply' })}`);
        return;
    }

    logInfo(`[chat-cleanup] delete ${JSON.stringify({ ...base, reason: failed ? 'failed_or_empty' : 'mode_all' })}`);
    deleteChatV2(qwenChatId)
        .then((ok) => {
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
    return safe;
}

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
    return {
        message: hasTools ? messagesToQwenPrompt(messages, tools, toolChoice) : buildStatelessTranscript(messages),
        files: [...uniqueClientFiles, ...prepared.files],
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
    req.url = req.url.replace(/\/v[12](?=\/|$)/g, '').replace(/\/+/g, '/');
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

function truncateForPrompt(value, maxLen = 240) {
    const text = String(value || '');
    return text.length > maxLen ? text.slice(0, maxLen).trimEnd() + '…' : text;
}

function compactJsonSchema(schema, depth = 0) {
    if (!schema || typeof schema !== 'object' || depth > 2) return schema;
    if (Array.isArray(schema)) return schema.slice(0, 20).map(item => compactJsonSchema(item, depth + 1));

    const out = {};
    for (const key of ['type', 'enum', 'required', 'default']) {
        if (schema[key] !== undefined) out[key] = schema[key];
    }
    if (schema.description) out.description = truncateForPrompt(schema.description, depth === 0 ? 180 : 90);
    if (schema.properties && typeof schema.properties === 'object') {
        out.properties = {};
        for (const [name, prop] of Object.entries(schema.properties)) {
            out.properties[name] = compactJsonSchema(prop, depth + 1);
        }
    }
    if (schema.items) out.items = compactJsonSchema(schema.items, depth + 1);
    if (schema.oneOf) out.oneOf = compactJsonSchema(schema.oneOf, depth + 1);
    if (schema.anyOf) out.anyOf = compactJsonSchema(schema.anyOf, depth + 1);
    return out;
}

function toolsToPrompt(tools) {
    if (!Array.isArray(tools) || tools.length === 0) return '';

    const priorityNames = new Set([
        'skill_view', 'skills_list', 'skill_manage',
        'read_file', 'search_files', 'write_file', 'patch', 'terminal', 'process',
        'web_search', 'web_extract', 'session_search', 'todo', 'clarify', 'delegate_task'
    ]);

    const schemas = tools.map(tool => {
        const fn = tool?.function || tool;
        if (!fn?.name) return null;
        return {
            name: fn.name,
            description: truncateForPrompt(fn.description || '', priorityNames.has(fn.name) ? 420 : 180),
            parameters: compactJsonSchema(fn.parameters || { type: 'object', properties: {} }),
            priority: priorityNames.has(fn.name) ? 0 : 1
        };
    }).filter(Boolean).sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));

    if (schemas.length === 0) return '';

    const toolNames = schemas.map(s => s.name).join(', ');
    const skillRules = schemas.some(s => s.name === 'skill_view') ? `
SKILL RULES ARE HARD REQUIREMENTS:
- If the system prompt says a skill MUST be loaded, you MUST call skill_view before answering.
- If the user asks about Hermes Agent setup/config/providers/models/tools/skills/gateway/plugins/troubleshooting, FIRST call:
  {"tool_calls":[{"name":"skill_view","arguments":{"name":"hermes-agent"}}]}
- If a task is related to any listed skill category, call skill_view with the most relevant skill name before giving the final answer.
- After receiving a skill_view result, use it, then continue normally or call the next needed tool.
` : '';

    return `

OPENAI-COMPATIBLE TOOL CALLING ADAPTER ACTIVE.
You are behind a proxy that converts your JSON into real OpenAI tool_calls. Native prose like "I will use X" is NOT a tool call.

Available tool names exactly:
${toolNames}

${skillRules}
GENERAL TOOL RULES:
- When an action, lookup, file read/write, command, web search, calculation, or verification is needed, CALL A TOOL instead of describing the action.
- If the user asks you to do something, and a suitable tool exists, respond with a tool call first.
- Never invent tool results. After tool results appear in the conversation, use them to continue.
- Use exact tool names from the list above. Do not prefix names with namespaces.

TOOL CALL OUTPUT FORMAT — respond ONLY with minified JSON, no markdown, no prose:
{"tool_calls":[{"name":"tool_name","arguments":{}}]}

Multiple calls are allowed:
{"tool_calls":[{"name":"skill_view","arguments":{"name":"hermes-agent"}},{"name":"terminal","arguments":{"command":"pwd"}}]}

Supported fallback shapes also work, but the format above is preferred.

Compact tool schemas:
${JSON.stringify(schemas.map(({ priority, ...schema }) => schema), null, 2)}

If no tool is needed and no skill rule applies, answer normally.`;
}
function parseToolCallJson(content) {
    if (typeof content !== 'string') return null;
    let text = content.trim();
    const fence = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    if (fence) text = fence[1].trim();
    const first = text.indexOf('{');
    const last = text.lastIndexOf('}');
    if (first > 0 || last !== text.length - 1) {
        if (first >= 0 && last > first) text = text.slice(first, last + 1);
    }
    const parseAttempts = [text];
    // Qwen sometimes emits one missing brace in the common shape:
    // {"tool_calls":[{"name":"x","arguments":{...}}]} -> may become ..."arguments":{...}]}
    if (/^\s*\{\s*"tool_calls"\s*:\s*\[\s*\{/.test(text) && /\}\]\}\s*$/.test(text)) {
        parseAttempts.push(text.replace(/\}\]\}\s*$/, '}}]}'));
    }
    if (/^\s*\{\s*"tool_calls"\s*:\s*\[/.test(text) && !/\}\s*$/.test(text)) {
        parseAttempts.push(text + '}');
    }

    for (const candidate of parseAttempts) {
        try {
            const parsed = JSON.parse(candidate);
            let calls = null;
            if (Array.isArray(parsed.tool_calls)) {
                calls = parsed.tool_calls;
            } else if (parsed.function_call || parsed.tool_call) {
                calls = [parsed.function_call || parsed.tool_call];
            } else if (parsed.name || parsed.tool) {
                calls = [parsed];
            }
            if (!calls || calls.length === 0) continue;
            return calls.map((call, index) => {
                const name = call.name || call.tool || call.function?.name;
                const rawArgs = call.arguments ?? call.args ?? call.input ?? call.function?.arguments ?? {};
                const args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs || {});
                if (!name) return null;
                return {
                    id: call.id || `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
                    type: 'function',
                    function: { name, arguments: args },
                    index
                };
            }).filter(Boolean);
        } catch {
            // try next repair candidate
        }
    }
    return null;
}

function applyToolPrompt(systemMessage, tools) {
    const prompt = toolsToPrompt(tools);
    return prompt ? `${systemMessage || ''}${prompt}`.trim() : systemMessage;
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
    const allowed = toolNames(combinedTools);
    const required = toolRequiredParams(combinedTools);
    const nativeCalls = Array.isArray(result?.native_tool_calls) ? result.native_tool_calls : [];
    const normalized = Array.isArray(result?.tool_calls_normalized) ? result.tool_calls_normalized : null;
    if (normalized) {
        // chat.js sends the prose with the fence/JSON removed; keep it instead
        // of silently dropping it when tool_calls are present.
        const choice = enforceToolChoice(normalized, toolChoice);
        return {
            calls: normalizeOpenAIToolCalls(choice.calls),
            dropped: [...(result?.tool_calls_dropped || result?.native_tool_dropped || []), ...choice.dropped],
            cleanText: typeof result?.tool_calls_clean_text === 'string' ? result.tool_calls_clean_text : ''
        };
    }
    const content = result?.choices?.[0]?.message?.content || '';
    const parsed = parseToolCalls(content, allowed, required);
    const choice = enforceToolChoice(mergeToolCalls(nativeCalls, parsed.calls), toolChoice);
    const calls = normalizeOpenAIToolCalls(choice.calls);
    const dropped = [...(result?.native_tool_dropped || []), ...parsed.dropped, ...choice.dropped];
    // parsed.text is the prose with fence blocks stripped out
    const cleanText = typeof parsed.text === 'string' ? parsed.text.trim() : '';
    return { calls, dropped, cleanText };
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
        parentId: result.parentId || result.response_id,
        x_qwen_chat_id: result.chatId,
        x_qwen_parent_id: result.parentId || result.response_id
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
        usage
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
                writeProxyError(writeSse, mappedModel, `Error: ${result.error}`, Boolean(result.quotaLimited), errorTypeForResult(result));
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
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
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
            if (chatId && !isMeta) {
                logInfo(`Using chatId: ${chatId}, parentId: ${parentId || 'null'}`);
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
            const turns = hasUserTurn ? cloneMessages(messages)
                : Array.isArray(message) ? [{ role: 'user', content: [...message] }] : null;
            let files = null;
            let attachmentTokenObj = null;
            let prepareFreshChat = null;
            if (turns) {
                // A continued chat only needs this turn; keep the untouched input
                // so a retry that must switch chats can re-attach everything.
                const originalTurns = chatId && turns.length > 1 ? cloneMessages(turns) : null;
                const prepared = await prepareOpenAIImages(turns, { includeHistory: !chatId, signal });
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
            if (!chatId && freshChatMessage !== messageContent) messageContent = freshChatMessage;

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
                        isMeta ? null : chatId,
                        isMeta ? null : parentId,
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

                    if (result.error) {
                        writeProxyError(writeSse, mappedModel || DEFAULT_MODEL, `Error: ${result.error}`, hasStreamedChunks || Boolean(result.quotaLimited), errorTypeForResult(result));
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
                            { index: 0, delta: {}, finish_reason: 'stop' }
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

            const result = await sendMessage(messageContent, mappedModel, isMeta ? null : chatId, isMeta ? null : parentId, files, null, null, systemMessage, chatType || 't2t', size || null, waitForCompletion ?? true, 0, null, {
                ...reasoningOptionsFromEffort(req.body?.reasoning_effort),
                freshChatMessage,
                prepareFreshChat,
                tokenObj: attachmentTokenObj,
                signal
            });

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
            const result = await createChatV2(chatModel, name || 'New chat');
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

            // Use provided chatId OR restore from session
            let effectiveChatId = explicitChatId;
            let effectiveParentId = explicitParentId;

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

            // Extract system message if present
            const systemMessage = extractSystemMessage(messages);
            const { combinedTools } = buildCombinedTools(tools, functions, tool_choice);

            const hasTools = Array.isArray(combinedTools) && combinedTools.length > 0;

            const forcedTool = forcedToolName(tool_choice);
            if (forcedTool && hasTools
                && ![...toolNames(combinedTools)].some(name => normalizeToolName(name) === normalizeToolName(forcedTool))) {
                return res.status(400).json({ error: { message: `tool_choice names an undeclared tool: "${forcedTool}"`, type: 'invalid_request_error' } });
            }

            // A prompt carrying the whole transcript needs no Qwen-side memory:
            // reusing a chat would duplicate the context on every turn.
            const selfContained = hasTools || hasOpenAIToolState(messages);
            if (selfContained && !explicitChatId) {
                effectiveChatId = null;
                effectiveParentId = null;
            }
            // Only chats that a later turn continues survive the cleanup.
            const keepChat = !isMeta && Boolean(explicitChatId
                ? !explicitChatId.startsWith('chat_')
                : effectiveChatId && (conversationScope || ALLOW_UNSCOPED_SESSION_CHAT_RESTORE));

            // Upload OpenAI image_url / file parts to Qwen OSS and move them into
            // messages[].files - the shape Qwen Web actually understands.
            // When creating a brand-new Qwen chat (e.g. stateless or tool-calling
            // requests), include attachments from earlier history turns too.
            let imageFiles = [];
            let attachmentTokenObj = null;
            const isNewQwenChat = isMeta || !resolveQwenChatId(effectiveChatId);
            // Continuing a Qwen chat uploads only this turn. Keep the untouched
            // input so a retry that must switch chats can re-attach everything.
            const originalMessages = isNewQwenChat ? null : cloneMessages(messages);
            if (Array.isArray(messages)) {
                const preparedImages = await prepareOpenAIImages(messages, { includeHistory: isNewQwenChat, signal });
                if (preparedImages.aborted || signal.aborted) {
                    logInfo('Client disconnected during attachment upload; nothing sent to Qwen');
                    return res.end();
                }
                if (preparedImages.error) {
                    return res.status(400).json({ error: { message: preparedImages.error, type: 'invalid_request_error' } });
                }
                imageFiles = preparedImages.files || [];
                attachmentTokenObj = preparedImages.tokenObj || null;
                if (imageFiles.length) logInfo(`Prepared ${imageFiles.length} attachment(s) for Qwen`);
            }

            // When tools are present, fold the entire messages array (including system,
            // history, tool calls/results) into one Qwen-readable prompt using the
            // tool_call fence format that Qwen Web understands.  Qwen's web API does not
            // natively parse OpenAI tool schemas, so we never send payload.tools to it.
            let messageContent;
            let files = imageFiles;
            let promptSystemMessage = null; // system sent separately only when NO tools
            if (hasTools) {
                messageContent = messagesToQwenPrompt(messages, combinedTools, tool_choice);
                logInfo('Tool-aware prompt built via messagesToQwenPrompt (tool_call fence format)');
            } else {
                // A brand-new Qwen chat has no memory: send the whole history.
                const historyChatId = resolveQwenChatId(effectiveChatId);
                const preparedInput = prepareOpenAIMessageInput(messages, combinedTools, historyChatId);

                if (preparedInput.missingUser) {
                    logError('No user messages in request');
                    return res.status(400).json({ error: 'No user messages in request' });
                }
                messageContent = preparedInput.messageContent;
                files = [...(preparedInput.files || []), ...imageFiles];
                if (preparedInput.folded) {
                    logInfo('OpenAI/Hermes transcript folded into user message for context/tool-result preservation');
                }
                promptSystemMessage = systemMessage;

                // Images already moved to files[]; Qwen requires string content.
                if (Array.isArray(messageContent)) {
                    messageContent = stringifyOpenAIContent(messageContent);
                }
            }

            // Fresh-chat retries (captcha / CHAT_IN_PROGRESS / stream timeout) start a
            // new Qwen chat with no memory, so resend a self-contained transcript.
            // Tool routes already folded it into messageContent via messagesToQwenPrompt.
            const freshChatMessage = hasTools ? messageContent : buildStatelessTranscript(messages);
            const prepareFreshChat = originalMessages
                ? () => buildFreshChatInput(originalMessages, { tools: combinedTools, toolChoice: tool_choice, signal })
                : null;

            // qwenTools: only used for native-call collection when NOT using prompt-based tools
            // When hasTools, tools are encoded in the prompt; Qwen Web cannot parse payload.tools
            const qwenTools = null;

            // When tools are present, the full system+tools+history is already in messageContent
            // (built by messagesToQwenPrompt). Do not send a separate system message in that case.
            const toolAwareSystemMessage = hasTools ? null : applyToolPrompt(promptSystemMessage, combinedTools);
            if (toolAwareSystemMessage) {
                logInfo(`System message (non-tool): ${toolAwareSystemMessage.substring(0, 50)}${toolAwareSystemMessage.length > 50 ? '...' : ''}`);
            }

            if (isMeta) {
                effectiveChatId = null;
                effectiveParentId = null;
                logDebug('OpenWebUI meta-request: using separate chat (no history link)');
            }

            const resolvedModel = resolveRequestedModel(model, DEFAULT_MODEL, getAvailableModelsFromFile());
            if (!resolvedModel.model) {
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
            if (systemMessage) logInfo(`System message: ${systemMessage.substring(0, 50)}${systemMessage.length > 50 ? '...' : ''}`);

            // Log full message history
            logInfo(`History contains ${messages.length} messages: ${messages.map(m => m.role).join(', ')}`);
            if (effectiveChatId) {
                logInfo(`Using chatId: ${effectiveChatId}, parentId: ${effectiveParentId || 'null'}`);
            }

            const usageContext = {
                promptText: typeof messageContent === 'string' ? messageContent : '',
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

                    // Cleanup chat by configured policy (default all).
                    cleanupEphemeralChat(result, { explicitChatId, effectiveChatId, isMeta, model: mappedModel, keepChat });
                    if (result.error) forgetSessionChat(req, conversationScope);

                    let _captureCleanText = '';
                    let _captureDropped = [];
                    if (captureToolCalls) {
                        const { calls: toolCalls, dropped, cleanText } = resolveToolCalls(result, combinedTools, tool_choice);
                        _captureCleanText = cleanText;
                        _captureDropped = dropped;
                        if (toolCalls.length > 0) {
                            if (dropped.length > 0) logWarn(`Tool call parse dropped: ${dropped.join('; ')}`);
                            const reasoning = result?.choices?.[0]?.message?.reasoning_content || '';
                            writeToolCallsSse(res, mappedModel, result, toolCalls, cleanText, reasoning, {
                                skipReasoning: hasStreamedReasoning,
                                usageContext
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

                    // Save chatId to session for subsequent requests
                    if (keepChat && !result.error && result.chatId) {
                        if (shouldPersistSessionContext(conversationScope)) {
                            saveChatIdForSession(req, result.chatId, result.parentId, conversationScope);
                        }
                    }

                    if (result.error) {
                        writeProxyError(writeSse, mappedModel || DEFAULT_MODEL, `Error: ${result.error}`, hasStreamedChunks || Boolean(result.quotaLimited), errorTypeForResult(result));
                    } else if (captureToolCalls && _captureDropped.length > 0 && !_captureCleanText) {
                        // Tool-call blocks were broken/rejected even after retry and no prose remains.
                        // Never dump raw ```tool_call fences to the client as finish_reason:"stop".
                        writeProxyError(writeSse, mappedModel || DEFAULT_MODEL, `Invalid tool call: ${_captureDropped.join('; ')}`, hasStreamedChunks);
                    } else if (!hasStreamedChunks && result.choices && result.choices[0] && result.choices[0].message && result.choices[0].message.content) {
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
                            { index: 0, delta: {}, finish_reason: 'stop' }
                        ],
                        usage
                    });
                    res.write('data: [DONE]\n\n');
                    res.end();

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
                }
            } else {
                const qwenChatId = resolveQwenChatId(effectiveChatId);
                const result = await sendMessage(messageContent, mappedModel, qwenChatId, effectiveParentId, files, qwenTools, tool_choice, toolAwareSystemMessage, 't2t', null, true, 0, null, { ...reasoningOptions, tokenObj: attachmentTokenObj, declaredTools: combinedTools, freshChatMessage, prepareFreshChat, signal, keepChat });

                // Cleanup chat by configured policy (default all).
                cleanupEphemeralChat(result, { explicitChatId, effectiveChatId, isMeta, model: mappedModel, keepChat });
                if (result.error) forgetSessionChat(req, conversationScope);

                // Save chatId to session for subsequent requests
                if (keepChat && !result.error && result.chatId) {
                    if (shouldPersistSessionContext(conversationScope)) {
                        saveChatIdForSession(req, result.chatId, result.parentId, conversationScope);
                    }
                }

                if (result.error) {
                    const { status, body } = nonStreamErrorBody(result);
                    return res.status(status).json(body);
                }

                const { calls: toolCalls, dropped, cleanText: toolCleanText } = resolveToolCalls(result, combinedTools, tool_choice);
                if (toolCalls.length > 0) {
                    if (dropped.length > 0) logWarn(`Tool call parse dropped: ${dropped.join('; ')}`);
                    const reasoning = result?.choices?.[0]?.message?.reasoning_content || '';
                    return res.json(withoutDoomedChatIds(
                        buildOpenAIToolResponse(result, mappedModel, toolCalls, toolCleanText, reasoning, usageContext),
                        result,
                        { keepChat, isMeta }
                    ));
                }
                if (dropped.length > 0) {
                    logWarn(`Tool calls dropped with no usable calls: ${dropped.join('; ')}`);
                    if (!toolCleanText && Array.isArray(combinedTools) && combinedTools.length > 0 && tool_choice !== 'none') {
                        return res.status(502).json({
                            error: { message: `Invalid tool call: ${dropped.join('; ')}`, type: 'server_error' }
                        });
                    }
                }

                const finalContent = (Array.isArray(combinedTools) && combinedTools.length > 0 && tool_choice !== 'none' && toolCleanText)
                    ? toolCleanText
                    : (result.choices?.[0]?.message?.content || "");
                const finalReasoning = result.choices?.[0]?.message?.reasoning_content || '';
                const openaiResponse = {
                    id: result.id || "chatcmpl-" + Date.now(),
                    object: "chat.completion",
                    created: Math.floor(Date.now() / 1000),
                    model: result.model || mappedModel || DEFAULT_MODEL,
                    choices: result.choices || [{
                        index: 0,
                        message: {
                            role: "assistant",
                            content: finalContent,
                            ...(finalReasoning ? { reasoning_content: finalReasoning } : {})
                        },
                        finish_reason: "stop"
                    }],
                    usage: normalizeUsage(result.usage, {
                        ...usageContext,
                        completionText: finalContent,
                        reasoningText: finalReasoning
                    }),
                    chatId: result.chatId,
                    parentId: result.parentId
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

                res.json(withoutDoomedChatIds(openaiResponse, result, { keepChat, isMeta }));
            }
        } catch (error) {
            logError('Error processing request', error);
            res.status(500).json({ error: { message: 'Internal server error', type: "server_error" } });
        }
    });

    // OpenAI-compatible v1 endpoint (for Open WebUI and other clients)
    router.post('/v1/chat/completions', async (req, res) => {
        try {
            const { messages, model, stream, tools, functions, tool_choice, chatId } = req.body;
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

            logInfo(`Received OpenAI v1 request ${stream ? ' (stream)' : ''}`);

            if (!messages || !Array.isArray(messages) || messages.length === 0) {
                logError('Request without messages');
                return res.status(400).json({ error: 'Messages not specified' });
            }

            const isMeta = isOpenWebUiMetaRequest(messages);

            // Use provided chatId OR restore from session
            let effectiveChatId = explicitChatId;
            let effectiveParentId = explicitParentId;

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

            // Extract system message if present
            const systemMsg = messages.find(msg => msg.role === 'system');
            const systemMessage = systemMsg ? systemMsg.content : null;
            const { combinedTools } = buildCombinedTools(tools, functions, tool_choice);

            const hasTools = Array.isArray(combinedTools) && combinedTools.length > 0;

            // Upload OpenAI image_url / file parts to Qwen OSS and move them into
            // messages[].files - the shape Qwen Web actually understands.
            // When creating a brand-new Qwen chat (e.g. stateless or tool-calling
            // requests), include attachments from earlier history turns too.
            let imageFiles = [];
            let attachmentTokenObj = null;
            if (Array.isArray(messages)) {
                const isNewQwenChat = isMeta || !resolveQwenChatId(effectiveChatId);
                const preparedImages = await prepareOpenAIImages(messages, { includeHistory: isNewQwenChat });
                if (preparedImages.error) {
                    return res.status(400).json({ error: { message: preparedImages.error, type: 'invalid_request_error' } });
                }
                imageFiles = preparedImages.files || [];
                attachmentTokenObj = preparedImages.tokenObj || null;
                if (imageFiles.length) logInfo(`Prepared ${imageFiles.length} attachment(s) for Qwen`);
            }

            // When tools are present, fold the entire messages array (including system,
            // history, tool calls/results) into one Qwen-readable prompt using the
            // tool_call fence format that Qwen Web understands.  Qwen's web API does not
            // natively parse OpenAI tool schemas, so we never send payload.tools to it.
            let messageContent;
            let files = imageFiles;
            let promptSystemMessage = null; // system sent separately only when NO tools
            if (hasTools) {
                messageContent = messagesToQwenPrompt(messages, combinedTools, tool_choice);
                logInfo('Tool-aware prompt built via messagesToQwenPrompt (tool_call fence format)');
            } else {
                const preparedInput = prepareOpenAIMessageInput(messages, combinedTools, effectiveChatId);
                if (preparedInput.missingUser) {
                    logError('No user messages in request');
                    return res.status(400).json({ error: 'No user messages in request' });
                }
                messageContent = preparedInput.messageContent;
                files = [...(preparedInput.files || []), ...imageFiles];
                if (preparedInput.folded) {
                    logInfo('OpenAI/Hermes transcript folded into user message for context/tool-result preservation');
                }
                promptSystemMessage = systemMessage;

                // Convert OpenAI format content array to internal format
                if (Array.isArray(messageContent)) {
                    messageContent = messageContent.map(item => {
                        if (item.type === 'text') {
                            return { type: 'text', text: item.text };
                        } else if (item.type === 'image_url' && item.image_url) {
                            return { type: 'image', image: item.image_url.url };
                        } else if (item.type === 'image') {
                            return { type: 'image', image: item.image };
                        }
                        return item;
                    });
                }
            }

            // qwenTools: only used for native-call collection when NOT using prompt-based tools
            // When hasTools, tools are encoded in the prompt; Qwen Web cannot parse payload.tools
            const qwenTools = null;

            // When tools are present, the full system+tools+history is already in messageContent
            // (built by messagesToQwenPrompt). Do not send a separate system message in that case.
            const toolAwareSystemMessage = hasTools ? null : applyToolPrompt(promptSystemMessage, combinedTools);
            if (toolAwareSystemMessage) {
                logInfo(`System message (non-tool): ${toolAwareSystemMessage.substring(0, 50)}${toolAwareSystemMessage.length > 50 ? '...' : ''}`);
            }

            if (isMeta) {
                effectiveChatId = null;
                effectiveParentId = null;
                logDebug('OpenWebUI meta-request: using separate chat (no history link)');
            }

            const resolvedModel = resolveRequestedModel(model, DEFAULT_MODEL, getAvailableModelsFromFile());
            if (!resolvedModel.model) {
                logWarn(`[model-resolve] unsupported ${JSON.stringify({ requested: model, reason: resolvedModel.reason, endpoint: '/api/v1/chat/completions' })}`);
                return res.status(400).json({ error: { message: `Model "${model}" is not supported by this proxy.`, type: 'invalid_request_error', code: 'model_not_supported' } });
            }
            const mappedModel = resolvedModel.model;
            if (resolvedModel.requested && resolvedModel.requested !== mappedModel) {
                logInfo(`[model-resolve] ${JSON.stringify({ requested: resolvedModel.requested, mapped: mappedModel, reason: resolvedModel.reason, endpoint: '/api/v1/chat/completions' })}`);
            } else {
                logDebug(`[model-resolve] ${JSON.stringify({ requested: resolvedModel.requested, mapped: mappedModel, reason: resolvedModel.reason, endpoint: '/api/v1/chat/completions' })}`);
            }
            logInfo(`Using model: ${mappedModel}`);

            if (systemMessage) {
                logInfo(`System message: ${systemMessage.substring(0, 50)}${systemMessage.length > 50 ? '...' : ''}`);
            }

            // Log full message history
            logInfo(`History contains ${messages.length} messages: ${messages.map(m => m.role).join(', ')}`);
            if (effectiveChatId) {
                logInfo(`Using chatId: ${effectiveChatId}, parentId: ${effectiveParentId || 'null'}`);
            }

            const usageContext = {
                promptText: typeof messageContent === 'string' ? messageContent : '',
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

                let hasStreamedChunks = false;
                let streamedContent = '';
                let streamedReasoning = '';
                try {
                    const qwenChatId = await resolveQwenChatId(effectiveChatId, mappedModel);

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
                            // OpenWebUI does not expect role in chunks - only content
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
                            // Tool routes need the whole answer for tool-call
                            // parsing: stream it through Node with an internal
                            // sink instead of one long page.evaluate.
                            collectOnly: captureToolCalls,
                            declaredTools: combinedTools,
                            // Captcha notice must reach the client immediately,
                            // but as an out-of-band chunk — never as delta.content,
                            // which clients would glue onto the model's answer.
                            onCaptcha: (text) => writeProxyNotice(writeSse, mappedModel || DEFAULT_MODEL, text, 'captcha')
                        }
                    );

                    let _captureCleanText = '';
                    let _captureDropped = [];
                    if (captureToolCalls) {
                        const { calls: toolCalls, dropped, cleanText } = resolveToolCalls(result, combinedTools, tool_choice);
                        _captureCleanText = cleanText;
                        _captureDropped = dropped;
                        if (toolCalls.length > 0) {
                            if (dropped.length > 0) logWarn(`Tool call parse dropped: ${dropped.join('; ')}`);
                            const reasoning = result?.choices?.[0]?.message?.reasoning_content || '';
                            writeToolCallsSse(res, mappedModel, result, toolCalls, cleanText, reasoning, {
                                skipReasoning: hasStreamedReasoning,
                                usageContext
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

                    // Save chatId to session for subsequent requests
                    if (!isMeta && result.chatId) {
                        if (shouldPersistSessionContext(conversationScope)) {
                            saveChatIdForSession(req, result.chatId, result.parentId, conversationScope);
                        }
                    }

                    if (result.error) {
                        writeProxyError(writeSse, mappedModel || DEFAULT_MODEL, `Error: ${result.error}`, hasStreamedChunks || Boolean(result.quotaLimited), errorTypeForResult(result));
                    } else if (captureToolCalls && _captureDropped.length > 0 && !_captureCleanText) {
                        writeProxyError(writeSse, mappedModel || DEFAULT_MODEL, `Invalid tool call: ${_captureDropped.join('; ')}`, hasStreamedChunks);
                    } else if (!hasStreamedChunks && result.choices && result.choices[0] && result.choices[0].message && result.choices[0].message.content) {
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
                            { index: 0, delta: {}, finish_reason: 'stop' }
                        ],
                        usage
                    });
                    res.write('data: [DONE]\n\n');
                    res.end();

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
                }
            } else {
                const qwenChatId = await resolveQwenChatId(effectiveChatId, mappedModel);

                const result = await sendMessage(messageContent, mappedModel, qwenChatId, effectiveParentId, files, qwenTools, tool_choice, toolAwareSystemMessage, 't2t', null, true, 0, null, { ...reasoningOptions, tokenObj: attachmentTokenObj, declaredTools: combinedTools });

                // Save chatId to session for subsequent requests
                if (!isMeta && result.chatId) {
                    // If we used a generated effectiveChatId - save the mapping
                    if (effectiveChatId && effectiveChatId.startsWith('chat_') && result.chatId) {
                        mapChatId(effectiveChatId, result.chatId);
                        logDebug(`Mapping saved: ${effectiveChatId} -> ${result.chatId}`);
                    }
                    if (shouldPersistSessionContext(conversationScope)) {
                        saveChatIdForSession(req, result.chatId, result.parentId, conversationScope);
                    }
                }

                if (result.error) {
                    const { status, body } = nonStreamErrorBody(result);
                    return res.status(status).json(body);
                }

                // Extract final message content
                let messageText = '';
                if (result.choices && result.choices[0] && result.choices[0].message) {
                    messageText = result.choices[0].message.content || '';
                } else if (result.response && result.response.text) {
                    messageText = result.response.text;
                }

                const { calls: toolCalls, dropped, cleanText: toolCleanText } = resolveToolCalls({ ...result, choices: [{ index: 0, message: { role: 'assistant', content: messageText, ...(result?.choices?.[0]?.message?.reasoning_content ? { reasoning_content: result.choices[0].message.reasoning_content } : {}) }, finish_reason: 'stop' }] }, combinedTools, tool_choice);
                if (toolCalls.length > 0) {
                    if (dropped.length > 0) logWarn(`Tool call parse dropped: ${dropped.join('; ')}`);
                    const reasoning = result?.choices?.[0]?.message?.reasoning_content || '';
                    return res.json(buildOpenAIToolResponse(result, mappedModel, toolCalls, toolCleanText, reasoning, usageContext));
                }
                if (dropped.length > 0) {
                    logWarn(`Tool calls dropped with no usable calls: ${dropped.join('; ')}`);
                    if (!toolCleanText && Array.isArray(combinedTools) && combinedTools.length > 0 && tool_choice !== 'none') {
                        return res.status(502).json({
                            error: { message: `Invalid tool call: ${dropped.join('; ')}`, type: 'server_error' }
                        });
                    }
                }

                const finalReasoning = result.choices?.[0]?.message?.reasoning_content || '';
                const openaiResponse = {
                    id: result.id || "chatcmpl-" + Date.now(),
                    object: "chat.completion",
                    created: Math.floor(Date.now() / 1000),
                    model: result.model || mappedModel || DEFAULT_MODEL,
                    choices: [{
                        index: 0,
                        message: {
                            role: "assistant",
                            content: messageText,
                            ...(finalReasoning ? { reasoning_content: finalReasoning } : {})
                        },
                        finish_reason: "stop"
                    }],
                    usage: normalizeUsage(result.usage, {
                        ...usageContext,
                        completionText: messageText,
                        reasoningText: finalReasoning
                    }),
                    // Pass through metadata for context preservation
                    x_qwen_chat_id: result.chatId,
                    x_qwen_parent_id: result.parentId || result.response_id
                };

                // Save chat history for v1 endpoint
                if (result.chatId) {
                    // Save chatId to session for subsequent requests from the same client
                    if (!isMeta) {
                        try {
                            if (shouldPersistSessionContext(conversationScope)) {
                                saveChatIdForSession(req, result.chatId, result.parentId || result.response_id, conversationScope);
                            }
                        } catch (e) {
                            logDebug(`Failed to save chatId to session: ${e.message}`);
                        }
                    }

                    try {
                        const currentChat = loadHistory(result.chatId);
                        const responseMessage = {
                            role: 'assistant',
                            content: messageText
                        };
                        const updatedMessages = messages.concat([responseMessage]);
                        saveHistory(result.chatId, { ...currentChat, messages: updatedMessages });
                    } catch (e) {
                        logDebug(`Failed to save history: ${e.message}`);
                    }
                }

                res.json(openaiResponse);
            }
        } catch (error) {
            logError('Error processing v1 request', error);
            res.status(500).json({ error: { message: 'Internal server error', type: "server_error" } });
        }
    });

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

    // Endpoint for saving chat history (for Open WebUI)
    router.post('/chats/:chatId/history', async (req, res) => {
        try {
            const { chatId } = req.params;
            const { messages } = req.body;

            logInfo(`Request to save history for chat: ${chatId}`);

            if (!messages || !Array.isArray(messages)) {
                logError('Message history not specified or invalid');
                return res.status(400).json({ error: 'Message history must be an array' });
            }

            // Here you can add logic for saving history
            // For now just confirm saving
            res.json({
                success: true,
                chatId: chatId,
                messagesCount: messages.length
            });
        } catch (error) {
            logError('Error saving chat history', error);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    // Endpoint for getting chat history (for Open WebUI)
    router.get('/chats/:chatId/history', async (req, res) => {
        try {
            const { chatId } = req.params;

            logInfo(`History request for chat: ${chatId}`);

            // Here you can add logic for getting history from DB
            // For now return empty history
            res.json({
                success: true,
                chatId: chatId,
                messages: []
            });
        } catch (error) {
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
                true
            );

            if (result.error) {
                logError(`Qwen Chat image generation error: ${result.error}`);
                return res.status(500).json({ error: 'Image generation error via Qwen Chat', message: result.error, details: result.details });
            }

            const imageUrl = extractMediaUrl(result, 'image') || result.choices?.[0]?.message?.content || null;
            if (!imageUrl) {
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
                shouldWait
            );

            if (result.error) {
                logError(`Qwen Chat video generation error: ${result.error}`);
                return res.status(500).json({ error: 'Video generation error via Qwen Chat', message: result.error, details: result.details, task_id: result.task_id });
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
        try {
            const { taskId } = req.params;
            const wait = ['1', 'true', 'yes'].includes(String(req.query.wait || '').toLowerCase());
            if (!taskId) return res.status(400).json({ error: 'taskId is required' });

            const result = await pollQwenTaskStatus(taskId, wait);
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
