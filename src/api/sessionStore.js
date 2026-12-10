/**
 * Stateful conversation session store (ported and adapted from qwen-web2api/session.py).
 *
 * Tracks active Qwen chats and their latest server-side `responseId` so subsequent turns
 * can continue (or rewind/fork via checkpoints) by sending ONLY the new delta message(s)
 * with `parentId = responseId`, avoiding resending full conversation history.
 *
 * Invariant: never continue an existing Qwen chat when a valid `responseId` cannot be
 * determined — always fall back to starting a new chat (`kind: 'new'`, `chatId: null`,
 * `parentId: null`).
 */
import crypto from 'crypto';
import {
    SESSION_IDLE_TTL_MS,
    SESSION_MAX_SESSIONS,
    SESSION_MAX_TURNS
} from '../config.js';
import { attachmentFromPart } from './attachmentParts.js';

const MAX_CHECKPOINTS = 200;
const MAX_RESPONSE_MAP = 500;
// The assistant-text fingerprint only vetoes an unscoped match when at least this many candidate
// sessions share the history prefix (i.e. when there is something to disambiguate). With a single
// candidate a client that merely reformatted earlier assistant text keeps its session. Set to 1 to
// restore the strict "any fingerprint mismatch vetoes" behaviour.
const FPS_VETO_MIN_CANDIDATES = 2;

function nonNegInt(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function previewOf(m) {
    if (!m || typeof m !== 'object') return String(m ?? '').slice(0, 80);
    const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
    return String(text).replace(/\s+/g, ' ').slice(0, 80);
}

/**
 * Pure ownership/cleanup decision for one finished turn (routes.js finalizeTurn):
 *  - usedClientChat: the chat this turn REALLY ran in is the one the client supplied (a fresh-chat retry or a
 *    restart fallback runs in a proxy-created chat even when the request carried a chat_id);
 *  - sentToQwen: false when the failure left the chat untouched (client abort, 401, 429/quota), so the
 *    session stays valid and the next request continues it;
 *  - retained: the session survives the failure AND still points at the chat that this turn used, so the
 *    cleanup must not delete that chat (otherwise plan() would continue into a deleted chat).
 */
export function turnChatOwnership({ explicitChatId = null, result = null, plan = null } = {}) {
    const resultChatId = typeof result?.chatId === 'string' ? result.chatId : '';
    const explicit = typeof explicitChatId === 'string' ? explicitChatId : '';
    const status = Number(result?.status);
    const leavesSessionIntact = Boolean(result?.aborted) || status === 401 || status === 429 || Boolean(result?.quotaLimited);
    const usedClientChat = Boolean(explicit) && resultChatId === explicit;
    const retained = leavesSessionIntact && Boolean(plan?.session) && Boolean(resultChatId) && resultChatId === plan.chatId;
    return {
        usedClientChat,
        sentToQwen: !leavesSessionIntact,
        retained,
        keepOnFailure: retained || usedClientChat
    };
}

function sha1Hex(parts) {
    const raw = JSON.stringify(parts);
    return crypto.createHash('sha1').update(raw, 'utf8').digest('hex').slice(0, 16);
}

function digestStr(value) {
    return crypto.createHash('sha1').update(String(value || ''), 'utf8').digest('hex').slice(0, 16);
}

function normText(s) {
    return String(s || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

function normalizeRole(m) {
    const r = (m && typeof m === 'object' ? m.role : null) || 'user';
    return r === 'developer' ? 'system' : r;
}

function stringifyContent(content) {
    if (content === null || content === undefined) return '';
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        const parts = [];
        for (const item of content) {
            if (!item) continue;
            if (typeof item === 'string') {
                parts.push(item);
            } else if (typeof item === 'object') {
                if (item.type === 'text' || item.type === 'input_text' || item.type === 'output_text') {
                    if (item.text) parts.push(item.text);
                } else if (typeof item.text === 'string') {
                    parts.push(item.text);
                }
            }
        }
        return parts.filter(Boolean).join('\n');
    }
    return JSON.stringify(content);
}

function attachmentFingerprint(m) {
    if (!m || typeof m !== 'object') return [];
    const out = [];
    let idx = 0;

    if (Array.isArray(m.content)) {
        // Same reader as the uploader (attachmentParts.js): every shape that gets uploaded is part of the
        // fingerprint, so editing an attachment of an earlier turn is seen as an edit.
        for (const part of m.content) {
            const att = attachmentFromPart(part);
            if (att) {
                idx += 1;
                const digest = digestStr(String(att.source).replace(/\s+/g, ''));
                out.push(att.kind === 'image' ? ['img', idx, digest] : ['doc', idx, String(att.filename || ''), digest]);
            } else if (part && typeof part === 'object' && (part.type === 'file' || part.type === 'input_file')) {
                // Not uploadable (e.g. an opaque file_id): still part of the turn's identity.
                const fileObj = part.file && typeof part.file === 'object' ? part.file : part;
                const ref = fileObj.file_id || fileObj.id || '';
                if (ref) {
                    idx += 1;
                    out.push(['doc', idx, String(fileObj.filename || fileObj.name || ''), digestStr(String(ref))]);
                }
            }
        }
    }

    if (Array.isArray(m.files) && m.files.length > 0) {
        for (const f of m.files) {
            if (!f) continue;
            idx += 1;
            const key = typeof f === 'string' ? f : (f.id || f.url || JSON.stringify(f));
            out.push(['file', idx, digestStr(key)]);
        }
    }
    return out;
}

function fnOf(t) {
    if (!t || typeof t !== 'object') return null;
    if (t.type === 'function' && t.function && typeof t.function === 'object') return t.function;
    if (t.function && typeof t.function === 'object') return t.function;
    return t;
}

/**
 * Stable canonical hash of a single OpenAI message.
 */
export function canonMessage(m, { strictAssistant = false } = {}) {
    if (!m || typeof m !== 'object') return sha1Hex(['?', String(m)]);
    const role = normalizeRole(m);
    const content = normText(stringifyContent(m.content));

    if (role === 'assistant') {
        const tcs = Array.isArray(m.tool_calls) ? m.tool_calls : [];
        if (tcs.length > 0) {
            const ids = tcs.map(tc => {
                const fn = tc && typeof tc === 'object' ? (tc.function || {}) : {};
                const id = tc && typeof tc === 'object' ? String(tc.id || '') : '';
                const name = String(fn.name || '');
                return id ? [id, name] : ['', name, normText(typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || ''))];
            });
            return sha1Hex(['a', 'tc', ids]);
        }
        if (m.function_call && typeof m.function_call === 'object') {
            return sha1Hex(['a', 'fc', String(m.function_call.name || '')]);
        }
        return sha1Hex(['a', 't', strictAssistant ? content : '']);
    }

    const fp = attachmentFingerprint(m);
    if (role === 'tool') {
        const tid = String(m.tool_call_id || '');
        return fp.length > 0 ? sha1Hex(['tool', tid, content, fp]) : sha1Hex(['tool', tid, content]);
    }
    return fp.length > 0 ? sha1Hex([role, content, fp]) : sha1Hex([role, content]);
}

export function hashMessages(messages, options = {}) {
    return (Array.isArray(messages) ? messages : []).map(m => canonMessage(m, options));
}

/**
 * Split text into fenced code blocks and the prose around them. CommonMark-style: a fence opens with 3+ backticks
 * or tildes (a backtick fence's info string has no backtick), closes on a line of the same character with at
 * least as many and nothing else, and everything in between is content, so an inner fence of a wider outer fence
 * stays content. An unclosed fence (cut-off reply) is prose.
 */
const LOOSE_FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
function splitFences(text) {
    const parts = [];
    let prose = [];
    let open = null;
    for (const line of text.split('\n')) {
        const m = LOOSE_FENCE_LINE.exec(line);
        if (open) {
            open.lines.push(line);
            if (m && m[1][0] === open.char && m[1].length >= open.ticks && m[2].trim() === '') {
                parts.push({ fenced: true, text: open.lines.join('\n') });
                open = null;
            }
        } else if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
            if (prose.length) {
                parts.push({ fenced: false, text: prose.join('\n') });
                prose = [];
            }
            open = { char: m[1][0], ticks: m[1].length, lines: [line] };
        } else {
            prose.push(line);
        }
    }
    if (open) prose = prose.concat(open.lines);
    if (prose.length) parts.push({ fenced: false, text: prose.join('\n') });
    return parts;
}

/**
 * Format-insensitive form of assistant text: Unicode NFKC, zero-width characters, markdown syntax
 * (emphasis, code ticks, headings, quotes, tables, bullets) and all whitespace removed. Words, digits and
 * the remaining punctuation stay, so "Deploy to PRODUCTION" vs "Deploy to STAGING only" differ while
 * "**Done**" vs "Done" or a re-wrapped paragraph do not. Fenced code blocks keep their exact text (only
 * trailing blanks are trimmed): indentation is meaning in Python/YAML/Makefiles.
 */
export function looseText(s) {
    const text = String(s || '')
        .normalize('NFKC')
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .replace(/\r\n?/g, '\n');
    return splitFences(text)
        .map(part => (part.fenced
            ? part.text.replace(/[ \t]+$/gm, '')
            : part.text
                .replace(/^[ \t]*[-*+\u2022][ \t]+/gm, '')
                .replace(/[*_~`#>|\\]/g, '')
                .replace(/\s+/g, '')))
        .filter(part => part !== '')
        .join('\u0001');
}

/**
 * Content fingerprint for plain-text assistant replies (used to tell conversations
 * apart when matching unscoped sessions without a conversation_id).
 */
export function fpMessage(m) {
    if (m && typeof m === 'object' && normalizeRole(m) === 'assistant'
        && (!Array.isArray(m.tool_calls) || m.tool_calls.length === 0)
        && !m.function_call) {
        // An empty reply keeps a fingerprint: '' means "none" (assistant turns with tool_calls), and a reply that
        // was committed empty but now shows text must be seen as an edit, not silently continued.
        return sha1Hex(['a', 't', 'fp', looseText(stringifyContent(m.content))]);
    }
    return '';
}

/**
 * Fingerprint of tool definitions + chat type. Tool changes invalidate prior chat context.
 */
export function ctxHash(tools = null, chatType = 't2t', model = '') {
    const defs = [];
    for (const t of Array.isArray(tools) ? tools : []) {
        const fn = fnOf(t);
        if (fn && fn.name) {
            defs.push([fn.name, fn.description || '', fn.parameters || {}]);
        }
    }
    // Switching model mid-conversation starts a new chat (full history) instead of continuing the old one.
    // An empty model keeps the legacy hash value.
    const m = typeof model === 'string' ? model.trim().toLowerCase() : '';
    return sha1Hex(m ? ['ctx', chatType || 't2t', defs, m] : ['ctx', chatType || 't2t', defs]);
}

export function commonPrefix(a = [], b = []) {
    const len = Math.min(a.length, b.length);
    let n = 0;
    while (n < len && a[n] === b[n]) n++;
    return n;
}

function isPlainAssistantText(m) {
    return normalizeRole(m) === 'assistant'
        && (!Array.isArray(m.tool_calls) || m.tool_calls.length === 0)
        && !m.function_call;
}

/**
 * A delta is what the client sent after the last turn the session recorded.
 * Default: user/tool messages only, ending on user/tool/function.
 * allowAssistantText: also accept PLAIN assistant text between user messages (a reply the client kept
 * although the session never recorded it, e.g. after Stop, or the history after an edited assistant message).
 * It must still end on a user message and carry no tool traffic: tool_calls / tool results in such a delta
 * cannot be replayed faithfully as text.
 */
function isValidDelta(delta, { allowAssistantText = false } = {}) {
    if (!Array.isArray(delta) || delta.length === 0) return false;
    const tail = normalizeRole(delta[delta.length - 1]);
    if (tail !== 'user' && tail !== 'tool' && tail !== 'function') return false;
    if (!delta.some(m => normalizeRole(m) === 'assistant')) return true;
    if (!allowAssistantText || tail !== 'user') return false;
    return delta.every(m => {
        const r = normalizeRole(m);
        if (r === 'tool' || r === 'function') return false;
        return r !== 'assistant' || isPlainAssistantText(m);
    });
}

/**
 * Where does a client's window of recent turns sit inside what the session recorded?
 * `tailC` / `tailR`: message hashes after the leading system messages (client / recorded); `fpsC` / `fpsR`: assistant
 * text fingerprints on the same indexing. The FIRST message must be found at a recorded position > 0, and then every
 * overlapping message has to match at its corresponding position - hash AND assistant text:
 *   { kind: 'none' }                              not a window
 *   { kind: 'aligned', offset, overlap }          the window repeats exactly what the session holds
 *   { kind: 'assistant_edited', at, offset, overlap }  same turns, but the assistant text at tail index `at` changed
 *   { kind: 'diverged' }                          starts like recorded history, a later message differs
 */
function alignHistoryWindow(tailC, tailR, fpsC = [], fpsR = []) {
    if (!tailC.length) return { kind: 'none' };
    let seen = false;
    let edited = null;
    for (let k = 1; k < tailR.length; k++) {
        if (tailR[k] !== tailC[0]) continue;
        seen = true;
        const overlap = Math.min(tailC.length, tailR.length - k);
        let same = true;
        for (let i = 1; i < overlap; i++) {
            if (tailC[i] !== tailR[k + i]) { same = false; break; }
        }
        if (!same) continue;
        let at = -1;
        for (let i = 0; i < overlap; i++) {
            if (fpsC[i] && fpsR[k + i] && fpsC[i] !== fpsR[k + i]) { at = i; break; }
        }
        if (at < 0) return { kind: 'aligned', offset: k, overlap };
        if (!edited) edited = { kind: 'assistant_edited', at, offset: k, overlap };
    }
    if (edited) return edited;
    return seen ? { kind: 'diverged' } : { kind: 'none' };
}

function countLeadingSystem(messages) {
    let n = 0;
    while (n < messages.length && normalizeRole(messages[n]) === 'system') n++;
    return n;
}

/**
 * First index < n where both fingerprints exist and differ = an assistant message whose TEXT changed
 * (the history hash ignores assistant text on purpose). -1 when nothing changed.
 */
function fpMismatchAt(fps, cached, n) {
    const have = Array.isArray(cached) ? cached : [];
    for (let i = 0; i < n; i++) {
        if (!fps[i]) continue;
        const was = i < have.length ? have[i] : '';
        if (was && was !== fps[i]) return i;
    }
    return -1;
}

function hasPriorHistoryTurns(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return false;
    let nonSystem = 0;
    for (const m of messages) {
        if (!m || typeof m !== 'object') continue;
        const r = normalizeRole(m);
        if (r === 'system') continue;
        if (r === 'assistant' || r === 'tool' || r === 'function') return true;
        nonSystem += 1;
        if (nonSystem > 1) return true;
    }
    return false;
}

function findLastAssistantIndex(messages) {
    if (!Array.isArray(messages)) return -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (normalizeRole(messages[i]) === 'assistant') return i;
    }
    return -1;
}

export class SessionStore {
    constructor({
        idleTtlMs = SESSION_IDLE_TTL_MS,
        maxSessions = SESSION_MAX_SESSIONS,
        maxTurns = SESSION_MAX_TURNS,
        onEvict = null
    } = {}) {
        // 0 is valid: no idle expiry / unlimited sessions / unlimited turns.
        this.idleTtlMs = nonNegInt(idleTtlMs, 3_600_000);
        this.maxSessions = nonNegInt(maxSessions, 16);
        this.maxTurns = nonNegInt(maxTurns, 60);
        this.onEvict = typeof onEvict === 'function' ? onEvict : null;
        this.pool = new Map();             // sid -> session
        this.responseToChat = new Map();   // responseId -> { chatId, timestamp }
        this._pruneTimer = null;
    }

    /**
     * Forget everything about a chat that is being (or has been) deleted upstream: response-id
     * mappings would otherwise keep resolving to a dead chat, and idle sessions pointing at it
     * would continue into it.
     */
    forgetChat(chatId) {
        const cid = typeof chatId === 'string' ? chatId.trim() : '';
        if (!cid) return;
        for (const [rid, entry] of [...this.responseToChat.entries()]) {
            if (entry.chatId === cid) this.responseToChat.delete(rid);
        }
        for (const [sid, s] of [...this.pool.entries()]) {
            if (s.chatId === cid && !s.inFlight) this.pool.delete(sid);
        }
    }

    prune(now = Date.now()) {
        this._pruneExpired(now);
    }

    /** Expire idle/spent sessions even when no request arrives (plan() is the only other caller). */
    startPruneTimer(intervalMs = 60_000) {
        if (this._pruneTimer) return;
        this._pruneTimer = setInterval(() => {
            try { this._pruneExpired(); } catch { /* ignore */ }
        }, intervalMs);
        if (typeof this._pruneTimer.unref === 'function') this._pruneTimer.unref();
    }

    stopPruneTimer() {
        if (this._pruneTimer) clearInterval(this._pruneTimer);
        this._pruneTimer = null;
    }

    /** Release every session (shutdown). Each one goes through the evict handler. Returns the count. */
    drain(reason = 'shutdown') {
        const all = [...this.pool.values()];
        this.pool.clear();
        for (const s of all) this._notifyEvict(s, reason);
        this.responseToChat.clear();
        return all.length;
    }

    setEvictHandler(fn) {
        this.onEvict = typeof fn === 'function' ? fn : null;
    }

    /** True when a session other than `session` still tracks the same Qwen chat. */
    _chatTrackedElsewhere(session) {
        for (const s of this.pool.values()) {
            if (s !== session && s.chatId === session.chatId) return true;
        }
        return false;
    }

    _notifyEvict(session, reason) {
        if (this.onEvict && session && session.chatId) {
            // Two sessions can point at one chat (an explicit-id request continues a chat the proxy created). The
            // evict handler deletes the chat upstream, so an expiring record must not take a chat with it that a
            // fresher session is still using.
            if (this._chatTrackedElsewhere(session)) return;
            try {
                this.onEvict(session, reason);
            } catch { /* ignore cleanup callback errors */ }
        }
    }

    recordResponseId(responseId, chatId, now = Date.now()) {
        const rid = typeof responseId === 'string' ? responseId.trim() : '';
        const cid = typeof chatId === 'string' ? chatId.trim() : '';
        if (!rid || !cid) return;
        if (this.responseToChat.has(rid)) this.responseToChat.delete(rid);
        this.responseToChat.set(rid, { chatId: cid, timestamp: now });
        while (this.responseToChat.size > MAX_RESPONSE_MAP) {
            const oldestKey = this.responseToChat.keys().next().value;
            this.responseToChat.delete(oldestKey);
        }
    }

    getChatIdByResponseId(responseId, now = Date.now()) {
        const rid = typeof responseId === 'string' ? responseId.trim() : '';
        if (!rid) return null;
        const entry = this.responseToChat.get(rid);
        if (!entry) return null;
        if (this.idleTtlMs > 0 && now - entry.timestamp > this.idleTtlMs) {
            this.responseToChat.delete(rid);
            return null;
        }
        return entry.chatId;
    }

    _pruneExpired(now = Date.now()) {
        for (const [sid, s] of [...this.pool.entries()]) {
            if (s.inFlight) continue;
            const idle = this.idleTtlMs > 0 && now - s.lastUsedAt > this.idleTtlMs;
            // A session that reached maxTurns is skipped by _selectAuto() but would sit in the pool (holding
            // its Qwen chat) until the TTL: release it as soon as it is rotated out. Client-owned chats
            // (explicit chat_id) are never rotated by this limit.
            const spent = this.maxTurns > 0 && s.turns >= this.maxTurns && !s.hadExplicitChatId;
            if (idle || spent) {
                this.pool.delete(sid);
                this._notifyEvict(s, idle ? 'idle_ttl' : 'max_turns');
            }
        }
        if (this.idleTtlMs <= 0) return;
        for (const [rid, entry] of [...this.responseToChat.entries()]) {
            if (now - entry.timestamp > this.idleTtlMs) {
                this.responseToChat.delete(rid);
            }
        }
    }

    _drop(session, reason) {
        if (!session) return;
        if (this.pool.has(session.sid)) {
            this.pool.delete(session.sid);
            this._notifyEvict(session, reason);
        }
    }

    /**
     * @param {object}  session
     * @param {object}  [opts]
     * @param {boolean} [opts.dedupe=true] replace older sessions of the same conversation. Pass false when
     *   `session` is an existing pool entry being updated by commit(): its siblings are live concurrent turns
     *   or already-committed ones, and evicting them would delete chats that are still in use.
     */
    _put(session, { dedupe = true } = {}) {
        if (!session) return;
        if (dedupe && session.convId) {
            for (const [sid, old] of [...this.pool.entries()]) {
                if (old === session || old.inFlight) continue; // never evict a turn that is still running
                if (old.convId === session.convId && old.clientKey === session.clientKey) {
                    this.pool.delete(sid);
                    if (old.chatId !== session.chatId) {
                        this._notifyEvict(old, 'conv_replaced');
                    }
                }
            }
        }
        if (this.pool.has(session.sid)) this.pool.delete(session.sid);
        this.pool.set(session.sid, session);
        while (this.maxSessions > 0 && this.pool.size > this.maxSessions) {
            // Victim: the oldest one-shot session (turns<=1: titles, summaries and other requests that
            // never continue) before any real conversation; never an inFlight one, never the session
            // that was just stored.
            let victimKey = null;
            for (const [sid, s] of this.pool.entries()) {
                if (s.inFlight || s === session) continue;
                if (s.turns <= 1) {
                    victimKey = sid;
                    break;
                }
                if (!victimKey) victimKey = sid;
            }
            if (!victimKey) break;
            const victim = this.pool.get(victimKey);
            this.pool.delete(victimKey);
            this._notifyEvict(victim, 'max_sessions');
        }
    }

    _findByChatId(chatId, { ctx, now }) {
        if (!chatId) return null;
        let best = null;
        for (const s of this.pool.values()) {
            if (s.chatId !== chatId) continue;
            if (s.inFlight) continue;
            if (this.idleTtlMs > 0 && now - s.lastUsedAt > this.idleTtlMs) continue;
            if (ctx && s.ctx !== ctx) continue;
            if (!best || s.lastUsedAt > best.lastUsedAt) best = s;
        }
        return best;
    }

    _selectAuto(messages, hashes, fps, ctx, { convId = '', clientKey = '', allowUnscoped = true, now = Date.now() } = {}) {
        if (convId) {
            let best = null;
            for (const s of this.pool.values()) {
                if (s.inFlight) continue;
                if (this.idleTtlMs > 0 && now - s.lastUsedAt > this.idleTtlMs) continue;
                if (this.maxTurns > 0 && s.turns >= this.maxTurns) continue;
                if (s.ctx !== ctx || !s.responseId) continue;
                if (s.convId !== convId) continue;
                if (clientKey && s.clientKey && s.clientKey !== clientKey) continue;
                if (!best || s.lastUsedAt > best.lastUsedAt) best = s;
            }
            return { session: best, ambiguous: false };
        }

        if (!allowUnscoped) return { session: null, ambiguous: false };

        const cands = [];
        for (const s of this.pool.values()) {
            if (s.inFlight) continue;
            if (this.idleTtlMs > 0 && now - s.lastUsedAt > this.idleTtlMs) continue;
            if (this.maxTurns > 0 && s.turns >= this.maxTurns) continue;
            if (!s.hashes.length || s.ctx !== ctx || !s.responseId) continue;
            if (clientKey && s.clientKey && s.clientKey !== clientKey) continue;

            const n = commonPrefix(hashes, s.hashes);
            if (n < 1) continue;
            if (!messages.slice(0, n).some(m => normalizeRole(m) === 'user')) continue;

            let unverified = false;
            let mismatchAt = -1;
            for (let i = 0; i < n; i++) {
                if (!fps[i]) continue;
                const have = i < s.fps.length ? s.fps[i] : '';
                if (!have) unverified = true;
                else if (have !== fps[i]) {
                    mismatchAt = i;
                    break;
                }
            }
            cands.push({ n, unverified, mismatchAt, s });
        }

        if (cands.length === 0) return { session: null, ambiguous: false };
        // Assistant-text mismatch vetoes a candidate only when there are other candidates to tell apart.
        const viable = cands.length < FPS_VETO_MIN_CANDIDATES ? cands : cands.filter(c => c.mismatchAt < 0);
        if (viable.length === 0) {
            return {
                session: null,
                ambiguous: false,
                vetoed: cands.map(c => ({ at: c.mismatchAt, role: messages[c.mismatchAt]?.role || null, prefix: c.n }))
            };
        }
        const topN = Math.max(...viable.map(c => c.n));
        let top = viable.filter(c => c.n === topN);
        if (top.length > 1) {
            const verified = top.filter(c => !c.unverified && c.mismatchAt < 0);
            if (verified.length === 0) {
                return { session: null, ambiguous: true };
            }
            top = verified;
        }
        top.sort((a, b) => b.s.lastUsedAt - a.s.lastUsedAt);
        return { session: top[0].s, ambiguous: false, relaxed: top[0].mismatchAt >= 0 };
    }

    /**
     * Decide whether to continue/fork an existing Qwen chat using `responseId` as `parentId`,
     * or start a brand-new chat with full history.
     */
    plan({
        messages,
        tools = null,
        chatType = 't2t',
        explicitChatId = null,
        explicitParentId = null,
        convId = '',
        clientKey = '',
        forceNewChat = false,
        isMeta = false,
        enabled = true,
        allowFork = true,
        allowUnscoped = true,
        allowAssistantDelta = true,
        verifyAssistantText = true,
        verifyExplicitHistory = true,
        model = '',
        now = Date.now()
    } = {}) {
        this._pruneExpired(now);

        const hashes = hashMessages(messages);
        const fps = (Array.isArray(messages) ? messages : []).map(fpMessage);
        const ctx = ctxHash(tools, chatType, model);
        const normConvId = typeof convId === 'string' ? convId.trim() : '';

        const makeNew = (reason, extra = {}) => ({
            kind: 'new',
            reason,
            chatId: extra.chatId || null,
            parentId: null,
            baseN: 0,
            session: null,
            hashes,
            fps,
            ctx,
            convId: normConvId,
            clientKey,
            hasFullHistory: true,
            precreatedChat: Boolean(extra.precreatedChat),
            explicitMode: false,
            diag: extra.diag || null
        });

        if (isMeta) return makeNew('meta_request');
        if (forceNewChat) return makeNew('force_new_chat');
        if (!Array.isArray(messages) || messages.length === 0) return makeNew('empty_messages');

        let resolvedChatId = typeof explicitChatId === 'string' && explicitChatId.trim()
            ? explicitChatId.trim()
            : null;
        const resolvedParentId = typeof explicitParentId === 'string' && explicitParentId.trim()
            ? explicitParentId.trim()
            : null;

        // 1) Explicit parentId / response_id without chatId: resolve chatId from map or pool.
        if (resolvedParentId && !resolvedChatId) {
            resolvedChatId = this.getChatIdByResponseId(resolvedParentId, now);
            if (!resolvedChatId) {
                for (const s of this.pool.values()) {
                    if (s.responseId === resolvedParentId || s.checkpoints.some(c => c.parent === resolvedParentId)) {
                        resolvedChatId = s.chatId;
                        break;
                    }
                }
            }
            if (!resolvedChatId) {
                return makeNew('unresolvable_response_id');
            }
        }

        const deltaOpts = { allowAssistantText: Boolean(allowAssistantDelta) };

        // 2) Both chatId and responseId/parentId are known explicitly.
        if (resolvedChatId && resolvedParentId) {
            const matched = this._findByChatId(resolvedChatId, { ctx, now });
            if (matched) {
                let lcp = commonPrefix(hashes, matched.hashes);
                const editedAt = verifyAssistantText ? fpMismatchAt(fps, matched.fps, lcp) : -1;
                if (editedAt >= 0) lcp = editedAt;
                if (matched.responseId === resolvedParentId && lcp === matched.hashes.length && messages.length > lcp && isValidDelta(messages.slice(lcp), deltaOpts)) {
                    return {
                        kind: 'continue',
                        reason: 'explicit_parent_match',
                        chatId: resolvedChatId,
                        parentId: resolvedParentId,
                        baseN: lcp,
                        session: matched,
                        hashes,
                        fps,
                        ctx,
                        convId: normConvId || matched.convId,
                        clientKey,
                        hasFullHistory: true,
                        precreatedChat: false,
                        explicitMode: true
                    };
                }
                if (allowFork) {
                    for (let i = matched.checkpoints.length - 1; i >= 0; i--) {
                        const ck = matched.checkpoints[i];
                        if (ck.parent === resolvedParentId && ck.n >= 1 && ck.n <= lcp && isValidDelta(messages.slice(ck.n), deltaOpts)) {
                            return {
                                kind: 'fork',
                                reason: 'explicit_parent_checkpoint',
                                chatId: resolvedChatId,
                                parentId: resolvedParentId,
                                baseN: ck.n,
                                session: matched,
                                hashes,
                                fps,
                                ctx,
                                convId: normConvId || matched.convId,
                                clientKey,
                                hasFullHistory: true,
                                precreatedChat: false,
                                explicitMode: true
                            };
                        }
                    }
                }
            }
            // NOTE: this fallback trusts the client-supplied chatId + parentId and does NOT verify that
            // messages[0..baseN) matches what Qwen holds in that chat unless a session for it is known (there is no
            // session to compare with after a restart). Only what follows the last assistant message is sent.
            let link = null; // how this request extends the session we know (null: unrelated / unverifiable)
            // A session for this chat under a DIFFERENT context (the model or the tools changed) cannot be continued, but
            // it is still the only record of what the chat holds: the history check must not be skipped just because the
            // lookup is scoped to the current model (a model switch + an edited history would silently keep the old turns).
            const other = matched ? null : this._findByChatId(resolvedChatId, { ctx: null, now });
            const ref = matched || other;
            if (ref && (verifyAssistantText || verifyExplicitHistory || (matched && matched.responseId === resolvedParentId))) {
                // Leading system messages are skipped on both sides: a system prompt that changes every turn (date,
                // environment) is rebuilt per request and must not look like an edited history.
                const lead = countLeadingSystem(messages);
                const tailC = hashes.slice(lead);
                const tailR = ref.hashes.slice(lead);
                const lcpM = lead + commonPrefix(tailC, tailR);
                const lastAsstM = findLastAssistantIndex(messages);
                // We know this chat. The tail-only fallback below trusts the ids: right for a client that only sends new
                // input (or a window of its recent turns), wrong for one that carries the history from its start after
                // changing it (the chat keeps the old turns). Message COUNT is not evidence: a history that was edited and
                // then cut short is shorter than what the chat holds. The content tells them apart:
                //   - no assistant message at all: the client sent only new input, the ids are authoritative;
                //   - a window of recent turns (its first message sits later in the recorded history, position > 0):
                //     older ones were trimmed on purpose, the ids are authoritative - but ONLY while every message of
                //     the window repeats what the chat holds, at the corresponding position, hash and assistant text;
                //   - otherwise it carries earlier turns from the start: up to its last assistant they must match what
                //     the chat holds, no more and no fewer (fewer = it dropped turns the chat still contains).
                const win = alignHistoryWindow(tailC, tailR, fps.slice(lead), ref.fps.slice(lead));
                const isWindow = win.kind !== 'none';
                const carriesHistory = lastAsstM >= 0 && !isWindow;
                const diverged = carriesHistory
                    && (lcpM < Math.min(lastAsstM + 1, ref.hashes.length) || lastAsstM + 1 < ref.hashes.length);
                // The two checks are independent switches: an edited assistant TEXT (SESSION_VERIFY_ASSISTANT_TEXT) and
                // a history whose messages no longer match (SESSION_VERIFY_EXPLICIT_HISTORY).
                let editedM = -1;
                if (verifyAssistantText) {
                    if (win.kind === 'assistant_edited') editedM = lead + win.at;
                    else if (!isWindow) editedM = fpMismatchAt(fps, ref.fps, lcpM);
                }
                const historyChanged = verifyExplicitHistory && lastAsstM >= 0 && (diverged || win.kind === 'diverged');
                if (editedM >= 0 || historyChanged) {
                    return makeNew(editedM >= 0 ? 'assistant_edited' : 'explicit_history_diverged', {
                        diag: {
                            lcp: lcpM,
                            recorded: ref.hashes.length,
                            resent: lastAsstM + 1,
                            window: isWindow ? win.kind : null,
                            assistantEditedAt: editedM >= 0 ? editedM : null,
                            otherContext: !matched
                        }
                    });
                }
                if (matched && matched.responseId === resolvedParentId) {
                    // The ids point at the head of the session we hold: keep that session linked, so this turn extends
                    // it instead of leaving a second record for the same chat behind.
                    if (win.kind === 'aligned' || win.kind === 'assistant_edited') link = { consumed: win.overlap };
                    else if (win.kind === 'none' && lastAsstM < 0 && lcpM === lead) link = { consumed: 0 };
                }
            }
            const lastAsstIdx = findLastAssistantIndex(messages);
            let baseN = lastAsstIdx >= 0 ? lastAsstIdx + 1 : 0;
            if (link) {
                const lead = countLeadingSystem(messages);
                const from = lead + link.consumed; // first client message the session has not seen
                if (from < messages.length && isValidDelta(messages.slice(from), deltaOpts)) {
                    return {
                        kind: 'continue',
                        reason: 'explicit_parent_id',
                        chatId: resolvedChatId,
                        parentId: resolvedParentId,
                        baseN: link.consumed === 0 ? 0 : from,
                        recordedBase: matched.hashes.length,
                        session: matched,
                        hashes: [...matched.hashes, ...hashes.slice(from)],
                        fps: [...matched.fps, ...fps.slice(from)],
                        ctx,
                        convId: normConvId || matched.convId,
                        clientKey,
                        hasFullHistory: true,
                        precreatedChat: false,
                        explicitMode: true,
                        linked: true
                    };
                }
            }
            if (isValidDelta(messages.slice(baseN))) {
                return {
                    kind: 'continue',
                    reason: 'explicit_parent_id',
                    chatId: resolvedChatId,
                    parentId: resolvedParentId,
                    baseN,
                    session: null,
                    hashes,
                    fps,
                    ctx,
                    convId: normConvId,
                    clientKey,
                    hasFullHistory: true,
                    precreatedChat: false,
                    explicitMode: true
                };
            }
            return makeNew('bad_explicit_delta');
        }

        // 3) Explicit chatId WITHOUT parentId / responseId.
        if (resolvedChatId && !resolvedParentId) {
            const matched = this._findByChatId(resolvedChatId, { ctx, now });
            if (matched && matched.responseId) {
                let lcp = commonPrefix(hashes, matched.hashes);
                const editedAt = verifyAssistantText ? fpMismatchAt(fps, matched.fps, lcp) : -1;
                if (editedAt >= 0) lcp = editedAt;
                if (lcp === matched.hashes.length && messages.length > lcp && isValidDelta(messages.slice(lcp), deltaOpts)) {
                    return {
                        kind: 'continue',
                        reason: 'explicit_chat_session_match',
                        chatId: matched.chatId,
                        parentId: matched.responseId,
                        baseN: lcp,
                        session: matched,
                        hashes,
                        fps,
                        ctx,
                        convId: normConvId || matched.convId,
                        clientKey,
                        hasFullHistory: true,
                        precreatedChat: false,
                        explicitMode: true
                    };
                }
                if (allowFork) {
                    for (let i = matched.checkpoints.length - 1; i >= 0; i--) {
                        const ck = matched.checkpoints[i];
                        if (ck.n >= 1 && ck.n <= lcp && ck.parent && isValidDelta(messages.slice(ck.n), deltaOpts)) {
                            return {
                                kind: 'fork',
                                reason: 'explicit_chat_fork',
                                chatId: matched.chatId,
                                parentId: ck.parent,
                                baseN: ck.n,
                                session: matched,
                                hashes,
                                fps,
                                ctx,
                                convId: normConvId || matched.convId,
                                clientKey,
                                hasFullHistory: true,
                                precreatedChat: false,
                                explicitMode: true
                            };
                        }
                    }
                }
            }
            if (matched && matched.responseId) {
                // The store KNOWS this chat (it has answered in it) and the request carries nothing of its history: only
                // new user message(s). That is a delta on top of the recorded head, not an empty chat. A history that
                // starts like the recorded one (retry of an earlier turn) is a rewind, handled above.
                const lead = countLeadingSystem(messages);
                const rest = messages.slice(lead);
                if (rest.length > 0 && rest.every(m => normalizeRole(m) === 'user')
                    && commonPrefix(hashes.slice(lead), matched.hashes.slice(lead)) === 0) {
                    return {
                        kind: 'continue',
                        reason: 'explicit_chat_delta',
                        chatId: matched.chatId,
                        parentId: matched.responseId,
                        baseN: 0,
                        recordedBase: matched.hashes.length,
                        session: matched,
                        hashes: [...matched.hashes, ...hashes.slice(lead)],
                        fps: [...matched.fps, ...fps.slice(lead)],
                        ctx,
                        convId: normConvId || matched.convId,
                        clientKey,
                        hasFullHistory: true,
                        precreatedChat: false,
                        explicitMode: true,
                        linked: true
                    };
                }
            }
            if (!hasPriorHistoryTurns(messages)) {
                // Brand-new pre-created empty chat (e.g. POST /api/chats) on turn 1.
                return makeNew('precreated_empty_chat', { chatId: resolvedChatId, precreatedChat: true });
            }
            // Cannot determine responseId for this chatId -> start a new chat so history is not lost.
            return makeNew('missing_response_id_for_chat');
        }

        if (!enabled) {
            return makeNew('session_parent_disabled');
        }

        // 4) Automatic matching via history prefix / conversation_id.
        const { session: cur, ambiguous, vetoed, relaxed } = this._selectAuto(messages, hashes, fps, ctx, {
            convId: normConvId,
            clientKey,
            allowUnscoped,
            now
        });
        if (ambiguous) return makeNew('ambiguous_session');
        if (!cur) {
            return makeNew(normConvId ? 'unknown_conv_id' : 'no_session', vetoed ? { diag: { vetoed } } : {});
        }
        if (!cur.responseId) return makeNew('missing_response_id');

        let lcp = commonPrefix(hashes, cur.hashes);
        // The history hash ignores assistant text, so an edited assistant message does not move lcp even
        // though Qwen still holds the OLD text. Treat the first changed assistant message as the point where
        // the histories diverge: fork from an earlier checkpoint, or rebuild the context in a new chat.
        const editedAt = verifyAssistantText ? fpMismatchAt(fps, cur.fps, lcp) : -1;
        if (editedAt >= 0) lcp = editedAt;
        if (lcp === cur.hashes.length && messages.length > lcp) {
            const delta = messages.slice(lcp);
            if (!isValidDelta(delta, deltaOpts)) return makeNew('bad_delta');
            return {
                kind: 'continue',
                reason: delta.some(m => normalizeRole(m) === 'assistant') ? 'history_match_assistant_delta' : 'history_match',
                chatId: cur.chatId,
                parentId: cur.responseId,
                baseN: lcp,
                session: cur,
                hashes,
                fps,
                ctx,
                convId: normConvId || cur.convId,
                clientKey,
                hasFullHistory: true,
                precreatedChat: false,
                explicitMode: false,
                relaxed: Boolean(relaxed)
            };
        }

        if (allowFork) {
            for (let i = cur.checkpoints.length - 1; i >= 0; i--) {
                const ck = cur.checkpoints[i];
                if (!ck || ck.n < 1 || !ck.parent || ck.n > lcp) continue;
                const delta = messages.slice(ck.n);
                if (!isValidDelta(delta, deltaOpts)) continue;
                const why = editedAt >= 0
                    ? `assistant_edited@${editedAt}/${cur.hashes.length}`
                    : (hashes.length === cur.hashes.length - 1 && lcp === cur.hashes.length - 1)
                        ? 'retry_same_history'
                        : `history_rewound@${lcp}/${cur.hashes.length}`;
                return {
                    kind: 'fork',
                    reason: why,
                    chatId: cur.chatId,
                    parentId: ck.parent,
                    baseN: ck.n,
                    session: cur,
                    hashes,
                    fps,
                    ctx,
                    convId: normConvId || cur.convId,
                    clientKey,
                    hasFullHistory: true,
                    precreatedChat: false,
                    explicitMode: false
                };
            }
        }

        // Where did the client's history stop matching what Qwen holds? (a reminder injected into an
        // earlier message or a reformatted turn shows up here as an unexpectedly small lcp)
        return makeNew(editedAt >= 0 ? `assistant_edited@${editedAt}/${cur.hashes.length}` : `history_diverged@${lcp}/${cur.hashes.length}`, {
            diag: {
                lcp,
                assistantEditedAt: editedAt >= 0 ? editedAt : null,
                cachedLen: cur.hashes.length,
                incomingLen: hashes.length,
                incomingRole: messages[lcp]?.role || null,
                incomingPreview: previewOf(messages[lcp])
            }
        });
    }

    beginTurn(plan) {
        if (plan?.session) {
            plan.session.inFlight = true;
        }
    }

    endTurn(plan) {
        if (plan?.session) {
            plan.session.inFlight = false;
        }
    }

    commit(plan, {
        chatId,
        responseId,
        assistantContent = '',
        toolCalls = null,
        proxyCreated = false,
        hadExplicitChatId = false,
        now = Date.now()
    } = {}) {
        if (plan?.session) {
            plan.session.inFlight = false;
        }

        const cid = typeof chatId === 'string' ? chatId.trim() : '';
        const rid = typeof responseId === 'string' ? responseId.trim() : '';

        // Invariant: without a valid responseId, do not keep/advance a session.
        if (!cid || !rid) {
            if (plan?.session) {
                this._drop(plan.session, 'missing_response_id');
            }
            return { committed: false, reason: 'missing_response_id' };
        }

        this.recordResponseId(rid, cid, now);

        if (!plan) {
            return { committed: true, chatId: cid, responseId: rid };
        }

        const asstMsg = {
            role: 'assistant',
            content: assistantContent || '',
            ...(Array.isArray(toolCalls) && toolCalls.length > 0 ? { tool_calls: toolCalls } : {})
        };
        const newHashes = [...(plan.hashes || []), canonMessage(asstMsg)];
        const newFps = [...(plan.fps || []), fpMessage(asstMsg)];

        const switchedChat = plan.chatId && cid !== plan.chatId;
        if (switchedChat && plan.session) {
            // Fresh-chat retry created a new Qwen chat; drop the stale old session.
            this._drop(plan.session, 'switched_to_fresh_chat');
        }

        const cur = (!switchedChat && plan.session && this.pool.has(plan.session.sid))
            ? plan.session
            : null;

        if (plan.kind === 'new' || !cur || switchedChat) {
            // The same Qwen chat may already be tracked by an older record (an explicit chat/parent id request whose
            // plan carried no session, or a client-owned chat the proxy created earlier). Adopt it instead of leaving
            // two records for one chat: the stale one would later expire alone and its eviction would delete a chat
            // that this fresher session is using. Ownership flags are kept (any record that owns the chat).
            let inheritedProxyCreated = false;
            let inheritedExplicit = false;
            for (const [sid, old] of [...this.pool.entries()]) {
                if (old.chatId !== cid || old.inFlight) continue;
                this.pool.delete(sid);
                inheritedProxyCreated = inheritedProxyCreated || Boolean(old.proxyCreated);
                inheritedExplicit = inheritedExplicit || Boolean(old.hadExplicitChatId);
            }
            const session = {
                sid: crypto.randomUUID().slice(0, 8),
                chatId: cid,
                responseId: rid,
                hashes: newHashes,
                fps: newFps,
                ctx: plan.ctx,
                convId: plan.convId || '',
                clientKey: plan.clientKey || '',
                checkpoints: [],
                turns: 1,
                createdAt: now,
                lastUsedAt: now,
                inFlight: false,
                proxyCreated: Boolean(proxyCreated) || inheritedProxyCreated,
                hadExplicitChatId: Boolean(hadExplicitChatId) || inheritedExplicit
            };
            this._put(session);
            return { committed: true, session, kind: 'new', chatId: cid, responseId: rid };
        }

        // Continuing or forking on the same session & chatId: record checkpoint before this turn. `recordedBase` is
        // the length of the history the session held BEFORE this turn when the request only carried a delta
        // (baseN indexes the client's messages, not the recorded ones).
        const ckN = Number.isInteger(plan.recordedBase) ? plan.recordedBase : plan.baseN;
        if (ckN >= 1 && plan.parentId) {
            const ck = { n: ckN, parent: plan.parentId };
            cur.checkpoints = cur.checkpoints.filter(c => c.n < ckN).concat([ck]).slice(-MAX_CHECKPOINTS);
        }
        cur.hashes = newHashes;
        cur.fps = newFps;
        cur.responseId = rid;
        cur.convId = plan.convId || cur.convId;
        cur.turns += 1;
        cur.lastUsedAt = now;
        cur.inFlight = false;
        // Updating a session that is already in the pool: do not dedupe against its siblings (a concurrent
        // turn on the same conversation owns its own chat).
        this._put(cur, { dedupe: false });
        return { committed: true, session: cur, kind: plan.kind, chatId: cid, responseId: rid };
    }

    fail(plan, reason = 'failed', { sentToQwen = true } = {}) {
        if (plan?.session) {
            plan.session.inFlight = false;
            if (sentToQwen) {
                this._drop(plan.session, reason);
            }
        }
    }

    snapshot() {
        return {
            sessions: [...this.pool.values()].map(s => ({
                sid: s.sid,
                chatId: s.chatId,
                responseId: s.responseId,
                turns: s.turns,
                messagesCount: s.hashes.length,
                checkpoints: s.checkpoints.length,
                convId: s.convId || null,
                inFlight: s.inFlight
            })),
            responseMappings: this.responseToChat.size
        };
    }
}

export const sessionStore = new SessionStore();
