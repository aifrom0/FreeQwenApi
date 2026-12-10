import { getBrowserContext, ensureBrowserConnection } from '../browser/browser.js';
import { saveAuthToken } from '../browser/session.js';
import { logInfo, logError, logWarn } from '../logger/index.js';
import { getAuthToken, extractAuthToken, pagePool, loadBaxiaHeaders, resolveAuthToken, recoverBrowserToken } from './chat.js';
import { forwardAbortToBrowserFetch } from './resilience.js';
import { decodeTokenInfo, isUnauthorizedResult } from './authRecovery.js';
import { splitStatelessHistoryTurns } from './toolCalls.js';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { STS_TOKEN_API_URL, OSS_SDK_URL, UPLOADS_DIR } from '../config.js';
import { MIME_EXTENSIONS, EXTENSION_MIMES, attachmentFromPart } from './attachmentParts.js';

const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'];
const DOCUMENT_EXTENSIONS = ['.pdf', '.doc', '.docx', '.txt'];
const DEFAULT_FILE_TYPE = 'file';
const IMAGE_FILE_TYPE = 'image';
const DOCUMENT_FILE_TYPE = 'document';

const DATA_URL_RE = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/;
const UPLOAD_CACHE_MAX = 200;
const UPLOAD_CACHE_TTL_MS = 15 * 60 * 1000;
const uploadedAttachmentCache = new Map();

function extFromMime(mime, fallbackName = '') {
    const mapped = MIME_EXTENSIONS[String(mime || '').toLowerCase()];
    if (mapped) return mapped;
    const ext = fallbackName ? path.extname(fallbackName).toLowerCase() : '';
    return ext || '.png';
}

function mimeFromUrl(url) {
    try {
        return EXTENSION_MIMES[path.extname(new URL(url).pathname).toLowerCase()] || null;
    } catch {
        return null;
    }
}

export async function attachmentSourceToBuffer(source, fallbackMime = 'image/png', fallbackName = '', { signal = null } = {}) {
    if (typeof source !== 'string' || !source.trim()) throw new Error('Empty attachment source');

    if (source.startsWith('data:')) {
        const match = source.match(DATA_URL_RE);
        if (!match) throw new Error('Invalid attachment data URL');
        const mime = (match[1] || fallbackMime || 'application/octet-stream').toLowerCase();
        const buffer = match[2]
            ? Buffer.from(match[3], 'base64')
            : Buffer.from(decodeURIComponent(match[3]), 'utf8');
        if (!buffer.length) throw new Error('Empty attachment data');
        return { buffer, mime, ext: extFromMime(mime, fallbackName), lastModified: Date.now() };
    }

    if (/^https?:\/\//i.test(source)) {
        const response = await fetch(source, signal ? { signal } : undefined);
        if (!response.ok) throw new Error(`Failed to download attachment: HTTP ${response.status}`);
        const buffer = Buffer.from(await response.arrayBuffer());
        if (!buffer.length) throw new Error('Empty attachment data');
        const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
            || mimeFromUrl(source)
            || fallbackMime
            || 'application/octet-stream';
        return { buffer, mime, ext: extFromMime(mime, fallbackName), lastModified: Date.now() };
    }

    // Raw base64 (OpenAI file_data sometimes omits data: prefix).
    // Reject any URL-like string first so that "file:///path/to/img.png" or
    // other unknown schemes are not silently decoded as garbage base64 (R9).
    // Reject any URL-like string (including single-slash file:/path) so it is not
    // silently decoded as garbage base64. The regex catches both :// and :/ forms.
    if (/^[a-z][a-z0-9+\-.]*:\//i.test(source)) {
        throw new Error(`Unsupported URL scheme for attachment: ${source.split(':')[0]}`);
    }
    // Reject Windows absolute paths (C:\... or C:/...) that have no URL scheme.
    // These cannot be base64 and would decode as garbage (Fix #7 / R9 extension).
    // Do NOT reject Unix-style strings here: JPEG base64 starts with /9j/ which
    // matches /^\/[a-zA-Z0-9]/ but is perfectly valid base64 — only reject strings
    // that look like a real local path (contain path separators after the first char).
    if (/^[a-zA-Z]:[\\\/]/.test(source)) {
        throw new Error(`Local filesystem path is not a valid attachment source: ${source.slice(0, 60)}`);
    }
    // Reject strings that are clearly local paths (/home/user/..., /tmp/...) but NOT
    // base64: a local path contains a '/' after a non-base64 character sequence or has
    // multiple path segments. We detect this by checking for characters illegal in base64.
    // Base64 alphabet: A-Z a-z 0-9 + / = and optional whitespace. A local path like
    // /home/me/shot.png contains letters legal in base64 so we can't use alphabet alone;
    // instead check for a path separator followed by more path text (second slash means
    // it really is a path, not a one-character base64 prefix).
    if (/^\/[^/]+\//.test(source) && !/^[A-Za-z0-9+/\s=]+$/.test(source)) {
        throw new Error(`Local filesystem path is not a valid attachment source: ${source.slice(0, 60)}`);
    }
    if (fallbackMime) {
        const buffer = Buffer.from(source, 'base64');
        if (buffer.length > 0) {
            return { buffer, mime: fallbackMime, ext: extFromMime(fallbackMime, fallbackName), lastModified: Date.now() };
        }
    }
    throw new Error('Unsupported attachment source');
}

function buildQwenAttachmentFile(stsData, uploadResult, { filename, size, mime, lastModified, kind = 'image' }, token = null) {
    const id = stsData.file_id || uploadResult.fileId;
    const now = Date.now();
    const activeToken = token || getAuthToken();
    const userId = activeToken ? decodeTokenInfo(activeToken).accountId : null;
    const isImage = kind === 'image' || String(mime || '').startsWith('image/');
    const ext = path.extname(filename || '').toLowerCase();

    // Mirror the shape the real Qwen UI sends in messages[].files so the web
    // backend recognises the image/document attachment.
    return {
        type: isImage ? 'image' : 'file',
        file: {
            created_at: now,
            data: {},
            filename,
            hash: null,
            id,
            user_id: userId,
            meta: { name: filename, size, content_type: mime },
            update_at: now,
            lastModified,
            name: filename,
            webkitRelativePath: '',
            size,
            type: mime
        },
        id,
        url: uploadResult.url || stsData.file_url,
        name: filename,
        collection_name: '',
        progress: 100,
        status: 'uploaded',
        greenNet: 'success',
        size,
        error: '',
        itemId: crypto.randomUUID(),
        file_type: mime,
        showType: isImage ? 'image' : 'file',
        file_class: isImage ? 'vision' : (DOCUMENT_EXTENSIONS.includes(ext) ? 'document' : 'default'),
        uploadTaskId: crypto.randomUUID()
    };
}

function getCachedAttachment(cacheKey) {
    const entry = uploadedAttachmentCache.get(cacheKey);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
        uploadedAttachmentCache.delete(cacheKey);
        return null;
    }
    return {
        ...entry.value,
        itemId: crypto.randomUUID(),
        uploadTaskId: crypto.randomUUID()
    };
}

function setCachedAttachment(cacheKey, value) {
    if (uploadedAttachmentCache.size >= UPLOAD_CACHE_MAX) {
        const oldestKey = uploadedAttachmentCache.keys().next().value;
        if (oldestKey) uploadedAttachmentCache.delete(oldestKey);
    }
    uploadedAttachmentCache.set(cacheKey, {
        value,
        expiresAt: Date.now() + UPLOAD_CACHE_TTL_MS
    });
}

async function uploadAttachmentSource({ source, kind = 'image', filename: hintName = null, mime: hintMime = null }, tokenObj = null, signal = null) {
    const { buffer, mime, ext, lastModified } = await attachmentSourceToBuffer(
        source,
        hintMime || (kind === 'image' ? 'image/png' : 'application/pdf'),
        hintName || '',
        { signal }
    );
    signal?.throwIfAborted();
    const activeToken = tokenObj?.token || null;
    const accountScope = tokenObj?.id || (activeToken ? decodeTokenInfo(activeToken).accountId : null) || 'default';
    const hash = crypto.createHash('sha256').update(buffer).digest('hex');
    const cacheKey = `${accountScope}:${kind}:${mime}:${hash}`;
    const cached = getCachedAttachment(cacheKey);
    if (cached) {
        logInfo(`[attachment] Cache hit for ${kind} (${hash.slice(0, 12)}, ${buffer.length} bytes)`);
        return cached;
    }

    const filename = hintName || `${kind}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}${ext}`;
    const isImage = kind === 'image' || mime.startsWith('image/');
    const stsFileType = isImage
        ? IMAGE_FILE_TYPE
        : (DOCUMENT_EXTENSIONS.includes(ext.toLowerCase()) ? DOCUMENT_FILE_TYPE : DEFAULT_FILE_TYPE);

    const tempDir = path.resolve(process.cwd(), UPLOADS_DIR);
    fs.mkdirSync(tempDir, { recursive: true });
    const tempPath = path.join(tempDir, `${crypto.randomUUID()}${ext}`);
    try {
        fs.writeFileSync(tempPath, buffer);
        logInfo(`[attachment] Uploading ${filename} (${buffer.length} bytes, ${mime}, type=${stsFileType})`);
        const stsData = await getStsToken({ filename, filesize: String(buffer.length), filetype: stsFileType }, tokenObj, { signal });
        signal?.throwIfAborted();
        const uploaded = await uploadFile(tempPath, stsData, { signal });
        const fileObj = buildQwenAttachmentFile(stsData, uploaded, { filename, size: buffer.length, mime, lastModified, kind }, activeToken);
        setCachedAttachment(cacheKey, fileObj);
        return fileObj;
    } finally {
        try { fs.unlinkSync(tempPath); } catch { /* already removed */ }
    }
}

// Qwen Web accepts a plain string for messages[].content. OpenAI clients send
// arrays of parts; once images/files are moved into files[] we collapse what
// remains back into a string so the payload matches a real UI request.
function collapseImageMessageContent(content) {
    if (!Array.isArray(content)) return content;
    const chunks = [];
    for (const part of content) {
        if (!part) continue;
        if (typeof part === 'string') {
            chunks.push(part);
        } else if (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text') {
            chunks.push(part.text || '');
        } else if (part.type === 'file' || part.type === 'input_file') {
            const name = part.file?.filename || part.file?.name || part.filename || part.name
                || (typeof part.file === 'string' ? part.file : '') || part.file?.file_id || 'attachment';
            chunks.push(`[file: ${name}]`);
        } else {
            // Preserve any uncommon non-image part in a readable text form.
            const value = part.url || (typeof part.file === 'string' ? part.file : part.file?.filename) || part.name || '';
            chunks.push(`[${part.type}: ${value}]`);
        }
    }
    return chunks.filter(Boolean).join('\n');
}

// Pure selection step:
// - When continuing an existing Qwen chat (`includeHistory: false`, default),
//   only the CURRENT (last) user turn is uploaded because earlier turns already
//   live in Qwen's server-side history.
// - When creating a new Qwen chat (`includeHistory: true`, e.g. stateless or
//   tool-calling requests), ALL user turns' attachments are collected so
//   earlier images/files do not disappear on turn 2+.
export function collectImageParts(messages, { includeHistory = false } = {}) {
    const result = { currentParts: [], touchedMessages: new Set(), currentMessage: null, currentMessages: new Set(), answered: false };
    if (!Array.isArray(messages)) return result;

    const userMessages = messages.filter(msg => msg && msg.role === 'user');
    if (!userMessages.length) return result;
    const currentMessage = userMessages[userMessages.length - 1];
    result.currentMessage = currentMessage;

    // The current turn is every user message the assistant has not answered yet, not just the last one:
    // [user + broken image, user "analyse the image"] is ONE unanswered turn. When nothing is unanswered
    // (an agent tool loop: assistant tool_calls came after the last user message) the last user message is
    // still "current" but already answered.
    let lastAssistant = -1;
    messages.forEach((m, i) => { if (m && m.role === 'assistant') lastAssistant = i; });
    const unanswered = userMessages.filter(m => messages.indexOf(m) > lastAssistant);
    result.answered = unanswered.length === 0;
    const currentMessages = result.currentMessages = new Set(result.answered ? [currentMessage] : unanswered);

    const seenBySource = new Map();
    for (const msg of userMessages) {
        if (!Array.isArray(msg.content)) continue;
        // Snapshot - msg.content is mutated while attachment parts are stripped.
        for (const part of [...msg.content]) {
            const attachment = attachmentFromPart(part);
            if (!attachment) continue;
            result.touchedMessages.add(msg);

            const placeholder = attachment.kind === 'image'
                ? '[image]'
                : `[file: ${attachment.filename || 'attachment'}]`;

            let placeholderNode = null;
            const replace = (text) => {
                const index = msg.content.indexOf(part);
                if (index !== -1) {
                    placeholderNode = { type: 'text', text };
                    msg.content.splice(index, 1, placeholderNode);
                }
            };

            const isCurrent = currentMessages.has(msg);
            if (!isCurrent) {
                replace(placeholder);
                if (!includeHistory) continue;
            }
            const existing = seenBySource.get(attachment.source);
            if (existing) {
                // Avoid uploading identical attachments multiple times in one request.
                if (isCurrent && !currentMessages.has(existing.msg)) {
                    // Promote ownership to currentMessage: if a previously failed
                    // attachment is re-sent in the current turn with includeHistory:true,
                    // failures must be treated as current-turn errors (with placeholder)
                    // rather than silently spliced out of currentMessage.
                    existing.msg = msg;
                    existing.part = part;
                    existing.placeholderNode = null;
                } else if (isCurrent) {
                    const index = msg.content.indexOf(part);
                    if (index !== -1) msg.content.splice(index, 1);
                }
                continue;
            }
            const entry = { msg, part, placeholderNode, ...attachment };
            seenBySource.set(attachment.source, entry);
            result.currentParts.push(entry);
        }
    }
    return result;
}

// Names an attachment in error messages without leaking signed URL queries or
// echoing base64 data.
function describeAttachment({ source, kind, filename }, ordinal) {
    const label = `${kind} #${ordinal}`;
    if (filename) return `${label} "${filename}"`;
    try {
        const url = new URL(source);
        if (url.protocol === 'http:' || url.protocol === 'https:') {
            const shown = `${url.origin}${url.pathname}`;
            return `${label} (${shown.length > 120 ? `${shown.slice(0, 117)}...` : shown})`;
        }
    } catch { /* raw base64 or data URL */ }
    return label;
}

// Converts OpenAI `image_url` / internal `image` / `file` / `input_file` parts
// into Qwen OSS attachments, then strips them from content - Qwen expects
// attachments in messages[].files, not inside messages[].content.
export async function prepareOpenAIImages(messages, { includeHistory = false, tokenObj = null, signal = null } = {}) {
    if (!Array.isArray(messages)) return { files: [], fileEntries: [], error: null, tokenObj: null };

    const { currentParts, touchedMessages, currentMessage, currentMessages, answered } = collectImageParts(messages, { includeHistory });
    if (!touchedMessages.size) return { files: [], fileEntries: [], error: null, tokenObj: null };

    let resolvedTokenObj = tokenObj;
    if (!resolvedTokenObj && currentParts.length > 0) {
        const browserContext = await validateBrowserContext();
        resolvedTokenObj = await resolveAuthToken(browserContext);
        if (!resolvedTokenObj?.token) {
            return { files: [], fileEntries: [], error: 'Failed to get auth token for attachment upload', tokenObj: null };
        }
    }

    const files = [];
    const fileEntries = [];
    const currentTurnErrors = [];
    let currentTurnCount = 0;
    const aborted = () => ({ files: [], fileEntries: [], error: null, aborted: true, tokenObj: resolvedTokenObj });
    for (const item of currentParts) {
        if (signal?.aborted) return aborted();
        const { msg, part, kind, placeholderNode } = item;
        const msgIndex = messages.indexOf(msg);
        const isCurrentTurn = currentMessages.has(msg);
        if (isCurrentTurn) currentTurnCount++;
        try {
            const uploadedFile = await uploadAttachmentSource(item, resolvedTokenObj, signal);
            files.push(uploadedFile);
            fileEntries.push({ file: uploadedFile, msgIndex });
            const index = msg.content.indexOf(part);
            if (index !== -1) msg.content.splice(index, 1);
        } catch (error) {
            if (signal?.aborted) return aborted();
            logError(`[attachment] Failed to upload ${kind}${isCurrentTurn ? '' : ' (history)'}: ${error.message}`);
            if (isCurrentTurn) currentTurnErrors.push(`${describeAttachment(item, currentTurnCount)}: ${error.message}`);
            const failText = kind === 'image' ? '[image upload failed]' : '[file upload failed]';
            const index = msg.content.indexOf(part);
            if (index !== -1) {
                msg.content.splice(index, 1, { type: 'text', text: failText });
            } else if (placeholderNode) {
                placeholderNode.text = failText;
            }
        }
    }

    // Collapse only messages we changed, after every attachment part was removed.
    for (const msg of touchedMessages) {
        msg.content = collapseImageMessageContent(msg.content);
    }

    if (signal?.aborted) return aborted();

    // Every attachment of a NEW turn must reach Qwen, otherwise it answers as if
    // the file never existed. History failures only leave a placeholder (an old
    // 404 image must not freeze the conversation), and so does a turn that was
    // already answered: an agent tool loop resends it on every step, and a URL that
    // expired meanwhile must not end the loop.
    if (currentTurnErrors.length && !answered) {
        const error = `Attachment upload failed (${currentTurnErrors.length} of ${currentTurnCount}): ${currentTurnErrors.join('; ')}`;
        return { files: [], fileEntries: [], error, tokenObj: resolvedTokenObj };
    }
    // A text-less attachment message still needs a prompt for Qwen to answer.
    for (const msg of touchedMessages) {
        if (!String(msg.content || '').trim()) {
            msg.content = currentMessages.has(msg)
                ? 'Please describe the attached content.'
                : '[attachment]';
        }
    }
    return { files, fileEntries, error: null, tokenObj: resolvedTokenObj };
}

// Partition uploaded attachments (and optional client-supplied `m.files`) between
// `messages[0]` (history) and `messages[1]` (current turn) around `splitIndex`.
export function partitionFilesBySplitIndex(fileEntries = [], messages = [], splitIndex = -1, { includeClientFiles = false } = {}) {
    const seen = new Set();
    const entries = [];
    for (const entry of Array.isArray(fileEntries) ? fileEntries : []) {
        if (!entry || !entry.file) continue;
        const key = entry.file?.id || entry.file?.url || entry.file;
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push(entry);
    }
    if (includeClientFiles && Array.isArray(messages)) {
        for (let i = 0; i < messages.length; i++) {
            const msg = messages[i];
            if (!msg || msg.role !== 'user' || !Array.isArray(msg.files)) continue;
            for (const f of msg.files) {
                const key = f?.id || f?.url || f;
                if (seen.has(key)) continue;
                seen.add(key);
                entries.push({ file: f, msgIndex: i });
            }
        }
    }
    if (!Number.isInteger(splitIndex) || splitIndex <= 0) {
        return { historyFiles: [], currentFiles: entries.map(e => e.file) };
    }
    const historyFiles = [];
    const currentFiles = [];
    for (const entry of entries) {
        if (entry.msgIndex >= 0 && entry.msgIndex < splitIndex) historyFiles.push(entry.file);
        else currentFiles.push(entry.file);
    }
    return { historyFiles, currentFiles };
}

export function assembleSplitHistoryOutcome(messages, fileEntries, fallbackFiles, { includeClientFiles = false, twoTurn = null, toolFormat = 'fence' } = {}) {
    const resolved = twoTurn || splitStatelessHistoryTurns(messages, { toolFormat });
    const partitioned = partitionFilesBySplitIndex(fileEntries, messages, resolved.splitIndex, { includeClientFiles });
    const canUseSplit = Boolean(
        resolved.historyMessage
        && (String(resolved.currentMessage || '').trim().length > 0 || partitioned.currentFiles.length > 0)
    );
    if (!canUseSplit) {
        return { used: false, historyMessage: null, historyFiles: [], files: fallbackFiles };
    }
    return {
        used: true,
        messageContent: resolved.currentMessage,
        historyMessage: resolved.historyMessage,
        historyFiles: partitioned.historyFiles,
        files: partitioned.currentFiles
    };
}

async function validateBrowserContext() {
    await ensureBrowserConnection();
    const browserContext = getBrowserContext();
    if (!browserContext) throw new Error('Browser is not initialized');
    return browserContext;
}

async function validateAuthToken(browserContext, tokenObj = null) {
    if (tokenObj?.token) return tokenObj.token;

    const resolved = await resolveAuthToken(browserContext);
    if (resolved?.token) return resolved.token;

    let token = getAuthToken();
    if (!token) {
        logInfo('Auth token not found in memory, trying to extract from browser');
        token = await extractAuthToken(browserContext);
        if (!token) throw new Error('Failed to get auth token');
    }
    return token;
}

function newAbortId(prefix) {
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// `signal` (client Stop) reaches the fetch running inside the tab, so the tab is released as soon as the client
// leaves instead of when Qwen answers.
export async function getStsToken(fileInfo, tokenObj = null, { signal = null } = {}) {
    signal?.throwIfAborted();
    const browserContext = await validateBrowserContext();
    let token = await validateAuthToken(browserContext, tokenObj);
    logInfo(`Requesting STS token for file: ${fileInfo.filename}`);

    // A 401 on STS used to kill the upload even though the Qwen tab can refresh
    // its short-lived token. Give it exactly one retry with a fresh token.
    for (let attempt = 0; attempt < 2; attempt++) {
        let page = null;
        let disposeAbort = () => {};
        try {
            signal?.throwIfAborted();
            page = await pagePool.getPage(browserContext);
            signal?.throwIfAborted();
            const abortId = signal ? newAbortId('sts') : null;
            disposeAbort = forwardAbortToBrowserFetch(page, abortId, signal);
            // The real UI sends the full Baxia header set (Version/source/Timezone/
            // bx-*) on every /api/v2 request. Sending only Authorization makes WAF
            // serve a captcha challenge, which navigates the tab and kills the
            // evaluate context. Mirror the UI header set exactly.
            const extraHeaders = loadBaxiaHeaders() || {};
            const result = await page.evaluate(async (data) => {
                const abortCtl = new AbortController();
                if (data.abortId) {
                    window.__proxyAborts = window.__proxyAborts || {};
                    window.__proxyAborts[data.abortId] = abortCtl;
                }
                try {
                    const headers = { ...data.extraHeaders, 'Authorization': `Bearer ${data.token}` };
                    headers['X-Request-Id'] = crypto.randomUUID
                        ? crypto.randomUUID()
                        : String(Date.now()) + Math.random().toString(16).slice(2);
                    const response = await fetch(data.apiUrl, {
                        method: 'POST',
                        headers,
                        body: JSON.stringify(data.fileInfo),
                        signal: abortCtl.signal
                    });
                    if (response.ok) {
                        const text = await response.text();
                        try { return { success: true, data: JSON.parse(text) }; }
                        catch { return { success: false, status: 200, errorBody: text.slice(0, 200) }; }
                    }
                    return { success: false, status: response.status, statusText: response.statusText, errorBody: await response.text() };
                } catch (error) { return { success: false, error: error.toString() }; }
                finally { if (data.abortId && window.__proxyAborts) delete window.__proxyAborts[data.abortId]; }
            }, { apiUrl: STS_TOKEN_API_URL, token, fileInfo, extraHeaders, abortId });
            signal?.throwIfAborted();

            const body = result.success ? (result.data || {}) : null;
            if (result.success && body.success !== false) {
                // The API wraps credentials in { success, request_id, data: {...} }.
                // uploadFile() expects the inner data object.
                const payload = body.data || body;
                logInfo(`STS token successfully obtained for file: ${fileInfo.filename}`);
                return payload;
            }

            const unauthorized = isUnauthorizedResult({
                status: result.status,
                errorBody: result.errorBody,
                error: result.error,
                data: body?.data
            });
            if (attempt === 0 && unauthorized) {
                const refreshed = await recoverBrowserToken(browserContext, token);
                if (refreshed && refreshed !== token) {
                    logWarn('STS token rejected with 401; retrying once with refreshed token');
                    token = refreshed;
                    // The caller's tokenObj is the same object sendMessage() uses via
                    // options.tokenObj — propagate the refresh or the next attachment
                    // (and the chat request itself) will 401 again. Intentional mutation.
                    if (tokenObj) tokenObj.token = refreshed;
                    saveAuthToken(refreshed); // persist like every other refresh path
                    continue;
                }
            }

            if (body?.success === false) {
                throw new Error(`STS token rejected: ${body.data?.code || body.data?.details || 'unknown error'}`);
            }
            logError(`Error getting STS token: status=${result.status}, error=${result.errorBody || result.error}`);
            throw new Error(`Error getting STS token: ${result.statusText || result.error}`);
        } catch (error) {
            if (signal?.aborted) throw error.name === 'AbortError' ? error : (signal.reason ?? error);
            logError(`Error getting STS token: ${error.message}`, error);
            throw error;
        } finally {
            disposeAbort();
            if (page) { try { pagePool.releasePage(page); } catch (e) { logError('Error returning page to pool', e); } }
        }
    }
    throw new Error('Error getting STS token: authentication refresh failed');
}

export async function uploadFile(filePath, stsData, { signal = null } = {}) {
    signal?.throwIfAborted();
    const browserContext = await validateBrowserContext();
    logInfo(`Starting file upload: ${filePath}`);

    if (!stsData?.file_path || !stsData?.access_key_id || !stsData?.access_key_secret ||
        !stsData?.security_token || !stsData?.region || !stsData?.bucketname) {
        throw new Error('Invalid or incomplete STS token data');
    }

    logInfo(`[OSS] Uploading via browser`);
    logInfo(`[OSS] Region: ${stsData.region}, Bucket: ${stsData.bucketname}`);
    if (stsData.endpoint) logInfo(`[OSS] Endpoint: ${stsData.endpoint}`);

    const fileBuffer = fs.readFileSync(filePath);
    const fileBase64 = fileBuffer.toString('base64');
    logInfo(`[OSS] File size: ${fileBuffer.length} bytes`);

    let page = null;
    let disposeAbort = () => {};
    try {
        page = await pagePool.getPage(browserContext);
        signal?.throwIfAborted();
        const abortId = signal ? newAbortId('oss') : null;
        disposeAbort = forwardAbortToBrowserFetch(page, abortId, signal);
        const result = await page.evaluate(async (data) => {
            const abortCtl = new AbortController();
            if (data.abortId) {
                window.__proxyAborts = window.__proxyAborts || {};
                window.__proxyAborts[data.abortId] = abortCtl;
            }
            let client = null;
            // Settles the moment the client leaves: the SDK's put() takes no signal, so race it.
            const aborted = new Promise((_, reject) => {
                abortCtl.signal.addEventListener('abort', () => {
                    try { client && client.cancel && client.cancel(); } catch { /* nothing to cancel */ }
                    reject(new Error('aborted'));
                }, { once: true });
            });
            try {
                if (typeof window.OSS === 'undefined') {
                    await Promise.race([new Promise((resolve, reject) => {
                        const script = document.createElement('script');
                        script.src = data.ossSdkUrl;
                        script.onload = resolve;
                        script.onerror = reject;
                        document.head.appendChild(script);
                    }), aborted]);
                }
                const blob = new Blob([Uint8Array.from(atob(data.fileBase64), c => c.charCodeAt(0))]);
                client = new window.OSS({
                    region: data.stsData.region,
                    accessKeyId: data.stsData.access_key_id,
                    accessKeySecret: data.stsData.access_key_secret,
                    stsToken: data.stsData.security_token,
                    bucket: data.stsData.bucketname,
                    secure: true
                });
                await Promise.race([client.put(data.stsData.file_path, blob), aborted]);
                return { success: true };
            } catch (error) { return { success: false, error: error.toString() }; }
            finally { if (data.abortId && window.__proxyAborts) delete window.__proxyAborts[data.abortId]; }
        }, {
            fileBase64,
            abortId,
            ossSdkUrl: OSS_SDK_URL,
            stsData: { region: stsData.region, bucketname: stsData.bucketname, file_path: stsData.file_path, access_key_id: stsData.access_key_id, access_key_secret: stsData.access_key_secret, security_token: stsData.security_token }
        });

        signal?.throwIfAborted();
        if (result.success) {
            return { success: true, fileName: path.basename(filePath), url: stsData.file_url, fileId: stsData.file_id, filePath: stsData.file_path };
        }
        logError(`[OSS] Upload error: ${result.error}`);
        throw new Error(`OSS upload error: ${result.error}`);
    } catch (error) {
        if (signal?.aborted) throw error.name === 'AbortError' ? error : (signal.reason ?? error);
        logError(`Error uploading file to OSS: ${error.message}`, error);
        throw error;
    } finally {
        disposeAbort();
        if (page) { try { pagePool.releasePage(page); } catch (e) { logError('Error returning page to pool', e); } }
    }
}

export async function uploadFileToQwen(filePath) {
    try {
        if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);

        const fileName = path.basename(filePath);
        const fileSize = fs.statSync(filePath).size;
        const fileExt = path.extname(fileName).toLowerCase();

        let fileType = DEFAULT_FILE_TYPE;
        if (IMAGE_EXTENSIONS.includes(fileExt)) fileType = IMAGE_FILE_TYPE;
        else if (DOCUMENT_EXTENSIONS.includes(fileExt)) fileType = DOCUMENT_FILE_TYPE;

        const fileInfo = { filename: fileName, filesize: fileSize, filetype: fileType };
        const stsData = await getStsToken(fileInfo);
        const uploadResult = await uploadFile(filePath, stsData);
        return { ...uploadResult, fileInfo, stsData };
    } catch (error) {
        logError(`Error during file upload process: ${error.message}`, error);
        return { success: false, error: error.message };
    }
}

export default { getStsToken, uploadFile, uploadFileToQwen };
