// config.js - single source of configuration for the project.
// All values are read from env-variables with fallbacks to defaults.

function toBoolean(value) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value === 1;
    if (typeof value !== 'string') return false;
    return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

// --- API URLs --------------------------------------------------------------
const QWEN_BASE_URL = process.env.QWEN_BASE_URL || 'https://chat.qwen.ai';

export const CHAT_API_URL = process.env.CHAT_API_URL || `${QWEN_BASE_URL}/api/v2/chat/completions`;
export const CREATE_CHAT_URL = process.env.CREATE_CHAT_URL || `${QWEN_BASE_URL}/api/v2/chats/new`;
export const CHAT_PAGE_URL = process.env.CHAT_PAGE_URL || `${QWEN_BASE_URL}/`;
export const TASK_STATUS_URL = process.env.TASK_STATUS_URL || `${QWEN_BASE_URL}/api/v1/tasks/status`;
export const STS_TOKEN_API_URL = process.env.STS_TOKEN_API_URL || `${QWEN_BASE_URL}/api/v2/files/getstsToken`;
export const AUTH_SIGNIN_URL = process.env.AUTH_SIGNIN_URL || `${QWEN_BASE_URL}/auth?action=signin`;
export const OSS_SDK_URL = process.env.OSS_SDK_URL || 'https://gosspublic.alicdn.com/aliyun-oss-sdk-6.20.0.min.js';

// --- Timeouts (ms) ---------------------------------------------------------
export const PAGE_TIMEOUT = Number(process.env.PAGE_TIMEOUT) || 120_000;
export const AUTH_TIMEOUT = Number(process.env.AUTH_TIMEOUT) || 120_000;
export const NAVIGATION_TIMEOUT = Number(process.env.NAVIGATION_TIMEOUT) || 60_000;
export const RETRY_DELAY = Number(process.env.RETRY_DELAY) || 2_000;
export const STREAMING_CHUNK_DELAY = Number(process.env.STREAMING_CHUNK_DELAY) || 20;
// A stalled Node fetch used to hang forever (no protocolTimeout to rescue it).
// This is an IDLE timeout (re-armed by every received chunk), so long answers
// are never cut off while data is still flowing.
export const NODE_STREAM_TIMEOUT_MS = Number(process.env.NODE_STREAM_TIMEOUT_MS) || 180_000;
// Idle-silence grace period after an answer status:"finished" / finish_reason chunk
// while waiting for EOF/[DONE] or a follow-up phase (e.g. code_interpreter). Reset on
// every received `data:` frame (ignoring keep-alive `: ping` comments) so long multi-phase
// gaps stay alive without hanging indefinitely on idle connections.
export const SSE_COMPLETION_GRACE_MS = Number(process.env.SSE_COMPLETION_GRACE_MS) || 10_000;

// --- Limits ----------------------------------------------------------------
export const PAGE_POOL_SIZE = Number(process.env.PAGE_POOL_SIZE) || 3;
export const MAX_FILE_SIZE = Number(process.env.MAX_FILE_SIZE) || 10 * 1024 * 1024; // 10 MB
export const MAX_HISTORY_LENGTH = Number(process.env.MAX_HISTORY_LENGTH) || 100;
export const MAX_RETRY_COUNT = Number(process.env.MAX_RETRY_COUNT) || 3;
export const TASK_POLL_MAX_ATTEMPTS = Number(process.env.TASK_POLL_MAX_ATTEMPTS) || 90;
export const TASK_POLL_INTERVAL = Number(process.env.TASK_POLL_INTERVAL) || 2_000;

// Captcha watcher: poll Qwen tab state while a request is in flight, then wait
// this long for the user to solve the slider before giving up on the request.
export const CAPTCHA_POLL_INTERVAL_MS = Number(process.env.CAPTCHA_POLL_INTERVAL_MS) || 1_000;
export const CAPTCHA_WAIT_TIMEOUT_MS = Number(process.env.CAPTCHA_WAIT_TIMEOUT_MS) || 300_000;
// Desktop popup cooldown for captcha alerts (qwen-web2api
// captcha_notify_cooldown_sec): every detection is still logged with its
// source, but duplicate popups inside this window are suppressed.
export const CAPTCHA_NOTIFY_COOLDOWN_MS = Number(process.env.CAPTCHA_NOTIFY_COOLDOWN_MS) || 120_000;
// Non-stream clients get no captcha notice at all and usually time out long before
// CAPTCHA_WAIT_TIMEOUT_MS: they wait at most this long (stream clients keep the long wait).
export const CAPTCHA_WAIT_NONSTREAM_MS = Number(process.env.CAPTCHA_WAIT_NONSTREAM_MS) || 90_000;

// --- UX safeguards ----------------------------------------------------------
// Max characters of the single prompt sent to Qwen (history + tool schemas + system).
// 0 = off (only the [prompt-size] log line). Above the limit the proxy answers 400
// `context_length_exceeded` immediately so clients can compact instead of waiting
// for an opaque upstream failure.
export const MAX_PROMPT_CHARS = Number(process.env.MAX_PROMPT_CHARS) || 0;
// Soft tool-call nudge = a SECOND full generation. bare = only when the model emitted tool-call
// JSON after prose (likely a real call); all = also mid-sentence fences (old behaviour); off = never.
export const TOOL_SOFT_NUDGE = (process.env.TOOL_SOFT_NUDGE || 'bare').trim().toLowerCase();
// Opt-in: map an unsupported model name on /chat/completions to DEFAULT_MODEL (with a warning)
// instead of a 400. Useful for clients that send title/summary requests with their own model name.
export const FALLBACK_UNKNOWN_MODEL = toBoolean(process.env.FALLBACK_UNKNOWN_MODEL);

// --- Paths (relative to project root) --------------------------------------
export const SESSION_DIR = process.env.SESSION_DIR || 'session';
export const UPLOADS_DIR = process.env.UPLOADS_DIR || 'uploads';
export const LOGS_DIR = process.env.LOGS_DIR || 'logs';

// --- Browser ---------------------------------------------------------------
export const VIEWPORT_WIDTH = Number(process.env.VIEWPORT_WIDTH) || 1920;
export const VIEWPORT_HEIGHT = Number(process.env.VIEWPORT_HEIGHT) || 1080;
export const USER_AGENT = process.env.USER_AGENT || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const PUPPETEER_PROTOCOL_TIMEOUT_MS = Number(process.env.PUPPETEER_PROTOCOL_TIMEOUT_MS) || 300000;

// --- Server ----------------------------------------------------------------
export const PORT = Number(process.env.PORT) || 3264;
// Bind loopback by default: CDP + Authorization headers stay local unless the
// operator explicitly opts into LAN exposure with HOST=0.0.0.0.
export const HOST = process.env.HOST || '127.0.0.1';
export const DEFAULT_MODEL = process.env.DEFAULT_MODEL || 'qwen3.7-plus';
// Model used by /api/images and /api/videos when the request omits one. Like any
// chat model it must be listed in src/AvailableModels.txt.
export const CHAT_MEDIA_MODEL = process.env.CHAT_MEDIA_MODEL || 'qwen3.7-plus';
export const ALLOW_UNSCOPED_SESSION_CHAT_RESTORE = toBoolean(process.env.ALLOW_UNSCOPED_SESSION_CHAT_RESTORE);
// Reuse active Qwen chats by sending the previous assistant `response_id` as `parentId`
// with only the new delta message(s) instead of replaying full conversation history.
// Whenever a valid `response_id` cannot be determined, fall back to a new chat.
export const USE_RESPONSE_ID_PARENT = process.env.USE_RESPONSE_ID_PARENT === undefined
    ? true
    : toBoolean(process.env.USE_RESPONSE_ID_PARENT);
const SPLIT_HISTORY_USER_MESSAGE_ENV = toBoolean(process.env.SPLIT_HISTORY_USER_MESSAGE);
// Opt-in: split stateless multi-turn requests (e.g. OpenCode/Cline) into two Qwen user messages
// `[historyMessage, currentTurnMessage]` instead of flattening the entire transcript into one.
// Disabled automatically when USE_RESPONSE_ID_PARENT=true because Qwen v2 only persists
// messages[1] on its chat tree, so Turn 2+ chaining off Turn 1's response_id would drop
// messages[0] (history). Re-enable only with USE_RESPONSE_ID_PARENT=false.
export const SPLIT_HISTORY_USER_MESSAGE = USE_RESPONSE_ID_PARENT
    ? false
    : SPLIT_HISTORY_USER_MESSAGE_ENV;
export const SPLIT_HISTORY_OVERRIDDEN_BY_SESSION = USE_RESPONSE_ID_PARENT && SPLIT_HISTORY_USER_MESSAGE_ENV;
// 0 is a real value here (0 = no idle expiry / unlimited sessions / unlimited turns), so these
// must not use `|| default`.
function nonNegativeIntEnv(name, fallback) {
    const raw = process.env[name];
    if (raw === undefined || String(raw).trim() === '') return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}
export const SESSION_IDLE_TTL_MS = nonNegativeIntEnv('SESSION_IDLE_TTL_MS', 3_600_000);
export const SESSION_MAX_SESSIONS = nonNegativeIntEnv('SESSION_MAX_SESSIONS', 16);
export const SESSION_MAX_TURNS = nonNegativeIntEnv('SESSION_MAX_TURNS', 60);
// Match a session by message-history prefix when the client sends NO conversation id (OpenCode
// does not). This is the gate for the responseId -> parentId mechanism and REPLACES
// ALLOW_UNSCOPED_SESSION_CHAT_RESTORE for it (that flag only governs the legacy IP+UA restore).
export const SESSION_ALLOW_UNSCOPED = process.env.SESSION_ALLOW_UNSCOPED === undefined
    ? true
    : toBoolean(process.env.SESSION_ALLOW_UNSCOPED);
export const SESSION_FORK_ON_REWIND = process.env.SESSION_FORK_ON_REWIND === undefined
    ? true
    : toBoolean(process.env.SESSION_FORK_ON_REWIND);
// Keep continuing a session when the delta still holds plain assistant text (e.g. the client kept the
// half-written reply after the user pressed Stop). Off = legacy behaviour: `bad_delta` -> new chat with
// the full history. Used wherever a session we already know is matched: history-prefix (unscoped /
// conversation_id) and explicit chat id / parent id.
export const SESSION_ASSISTANT_DELTA = process.env.SESSION_ASSISTANT_DELTA === undefined
    ? true
    : toBoolean(process.env.SESSION_ASSISTANT_DELTA);
// Compare earlier plain-text assistant messages (format-insensitive) before reusing a session. When the
// client edited one, Qwen still holds the old text, so the context is rebuilt instead of continued. With explicit
// chat/parent ids the same applies to a client that re-sends the whole history after editing it (user or assistant).
// Off = legacy behaviour (assistant text ignored unless several sessions compete).
export const SESSION_VERIFY_ASSISTANT_TEXT = process.env.SESSION_VERIFY_ASSISTANT_TEXT === undefined
    ? true
    : toBoolean(process.env.SESSION_VERIFY_ASSISTANT_TEXT);
// Explicit chat id + parent id: when the client carries the history from its start (it has an assistant message and is not
// just a window of recent turns) and that history does not match what the chat holds, whether edited or cut short,
// rebuild the context instead of trusting the ids and sending only the tail. Message count is not evidence: a history
// that was edited and then cut short is shorter than the chat. Leading system messages are ignored. Off = trust the
// ids (an edited assistant message is still caught by SESSION_VERIFY_ASSISTANT_TEXT).
export const SESSION_VERIFY_EXPLICIT_HISTORY = process.env.SESSION_VERIFY_EXPLICIT_HISTORY === undefined
    ? true
    : toBoolean(process.env.SESSION_VERIFY_EXPLICIT_HISTORY);
// Qwen chat history cleanup mode for proxy-created Qwen chats.
//   all / 1 / true     (default) - delete chats created by this proxy after response;
//   failed             - delete only failed/errored chats;
//   off / 0 / false    - delete nothing.
// NOTE: with USE_RESPONSE_ID_PARENT=true the proxy keeps a chat alive between turns (the next
// turn continues it with parentId=responseId) and deletes it only when its session is
// evicted/expired/drained at shutdown, or when a turn fails. That session-eviction delete runs
// ONLY with 'all'; with 'failed' the chats of expired sessions stay in the Qwen UI.
// Set to 'failed' or 'off' if you need to inspect chats in Qwen UI.
const AUTO_DELETE_CHATS_MODE = (process.env.AUTO_DELETE_CHATS || 'all').trim().toLowerCase();
export const AUTO_DELETE_CHATS = ['1', 'true', 'yes', 'on', 'all'].includes(AUTO_DELETE_CHATS_MODE);
export const DELETE_FAILED_CHATS = AUTO_DELETE_CHATS || ['failed', 'error', 'errors'].includes(AUTO_DELETE_CHATS_MODE);

// --- Logging ---------------------------------------------------------------
export const LOG_LEVEL = process.env.LOG_LEVEL || 'info';
export const LOG_MAX_SIZE = Number(process.env.LOG_MAX_SIZE) || 5_242_880; // 5 MB
export const LOG_MAX_FILES = Number(process.env.LOG_MAX_FILES) || 5;
