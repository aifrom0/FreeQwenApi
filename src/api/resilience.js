// Pure helpers for transient network failures and Qwen captcha detection.
// Kept free of browser/IO dependencies so verify-resilience.mjs can run offline.

export const CAPTCHA_NOTICE =
    'Please resolve captcha to continue. Check the Qwen browser tab (a desktop alert was triggered); this request will resume automatically once verification is solved.';

const NETWORK_ERROR_RE = /network error|fetch failed|failed to fetch|econnreset|econnrefused|enotfound|ehostunreach|socket hang up|err_network|networkerror|network timeout|request timeout|aborted|the operation was aborted|timeout of \d+ms exceeded|\bterminated\b/i;

// Puppeteer cancels any CDP command (including a long page.evaluate) after
// `protocolTimeout`. Unlike a network fetch failure, the browser fetch may still
// be generating server-side, so recovery has to move to a fresh chat.
const PROTOCOL_TIMEOUT_RE = /runtime\.(?:callfunctionon|evaluate)\s+timed out|protocol\s*timeout|protocolerror|target\s*closed/i;

/**
 * A fetch that dies mid-flight (WAF reset, socket hang up, browser navigation)
 * is worth retrying on the same chat. HTTP/API errors are handled elsewhere,
 * and a partially streamed answer must never be replayed (would duplicate text).
 */
export function isRetryableNetworkError(response = {}) {
    if (!response || response.captcha || response.verification) return false;
    if (response.hasStreamedChunks === true) return false;
    if (Number(response.status) >= 400) return false;
    const text = [response.error, response.statusText].filter(Boolean).join(' ');
    return text ? NETWORK_ERROR_RE.test(String(text)) : false;
}

export function shouldRetryNetworkError(response, retryCount, maxRetryCount = 3) {
    return isRetryableNetworkError(response) && Number(retryCount) < Number(maxRetryCount);
}

/**
 * `Runtime.callFunctionOn timed out` / `Target closed` come from Puppeteer, not
 * from Qwen. They are retryable, but never replay into the old chat: the tab's
 * fetch may still be running upstream. Partial streams are excluded for the
 * same reason as network errors (would duplicate already-delivered text).
 */
export function isProtocolTimeoutError(response = {}) {
    if (!response || response.captcha || response.verification) return false;
    if (response.hasStreamedChunks === true) return false;
    if (Number(response.status) >= 400) return false;
    const text = [response.error, response.statusText].filter(Boolean).join(' ');
    return text ? PROTOCOL_TIMEOUT_RE.test(String(text)) : false;
}

/**
 * Node fetch stalled past NODE_STREAM_TIMEOUT_MS. Just like a protocol timeout,
 * Qwen may still be generating upstream, so recovery must use a fresh chat.
 */
export function isNodeStreamTimeout(response = {}) {
    if (!response || response.captcha || response.verification) return false;
    if (response.hasStreamedChunks === true) return false;
    if (Number(response.status) >= 400) return false;
    return response.nodeTimeout === true;
}

/**
 * Qwen refuses a second message while the previous answer is still generating:
 * HTTP 500 with `data.code = CHAT_IN_PROGRESS`. This happens routinely after a
 * captcha kills the browser fetch - the server-side generation keeps running.
 * Recovery must use a fresh chat, not wait on the abandoned one.
 */
export function isChatInProgress(response = {}) {
    if (!response || response.captcha) return false;
    const body = typeof response.errorBody === 'string'
        ? response.errorBody
        : typeof response.error === 'string' ? response.error : '';
    if (!body) return false;
    return /CHAT_IN_PROGRESS/i.test(body) || /chat\s+is\s+in\s+progress/i.test(body);
}

/** Visibility of an iframe/DOM box reported by puppeteer (`boundingBox()`). */
export function isVisibleBox(box) {
    return !!(box && Number(box.width) > 1 && Number(box.height) > 1);
}

// qwen-web2api (extension/bridge.js captchaSignal): a captcha element/frame
// must be at least 40x24 - 0x0 leftovers, tiny badges and hidden SDK
// containers are never a user-solvable challenge.
export const CAPTCHA_MIN_BOX = { width: 40, height: 24 };

export function isCaptchaVisibleBox(box) {
    return !!(box
        && Number(box.width) >= CAPTCHA_MIN_BOX.width
        && Number(box.height) >= CAPTCHA_MIN_BOX.height);
}

/**
 * Qwen's WAF shows a slider captcha (`nc_1_nocaptcha`) or redirects to
 * `_____tmd_____/report`; the login/verification stage also uses a
 * "Verification" page title. Return null when nothing captcha-like is found.
 */
export function detectCaptchaSignal({ url = '', title = '', text = '', html = '' } = {}) {
    const hay = [url, title, text, html].filter(Boolean).join(' ');
    if (!hay) return null;
    // A slider captcha is usually an iframe whose markers live in attributes
    // (id/class/src), not in body text - keep the match broad enough for that.
    if (/_____tmd_____|[?&/]captcha|captcha\.|baxia|nc_1_|captcha-verify|slider captcha|安全验证|滑块|拖动滑块|向右滑动|按住滑块/i.test(hay)) {
        return 'slider';
    }
    if (/\bverification\b/i.test(String(title || ''))) return 'verification';
    if (/verification required|verify you are human|unusual traffic|security check/i.test(hay)) {
        return 'verification';
    }
    return null;
}

/**
 * Body text on a chat tab contains chat titles like "Baxia Slider Captcha
 * Solver". detectCaptchaSignal() is deliberately broad for URLs/attributes,
 * but body text must only count an explicit challenge instruction.
 */
export function isCaptchaChallengeBodyText(text = '') {
    const body = String(text || '');
    if (!body) return null;
    if (/\b(?:please|kindly|need to|must)\s+(?:complete|solve|pass|finish)\b[^.\n]{0,60}\b(?:slider|captcha|verification|security check)\b/i.test(body)) return 'slider';
    if (/\bcomplete\s+the\s+(?:slider|captcha|verification|security check)\b/i.test(body)) return 'slider';
    if (/\b(?:verify|prove)\s+(?:you are|you're|that you are)\s+human\b/i.test(body)) return 'verification';
    if (/\b(?:captcha|verification)\s+(?:required|challenge|failed|expired)\b/i.test(body)) return 'verification';
    if (/\bsecurity check\b|\bunusual traffic\b/i.test(body)) return 'verification';
    if (/\bslider\s+(?:verification|challenge)\b/i.test(body)) return 'slider';
    // Explicit challenge phrases ported from qwen-web2api CAPTCHA_TEXT_RX.
    if (/\bslide\s+to\s+verify\b|\bdrag\s+the\s+slider\b/i.test(body)) return 'slider';
    if (/\bare\s+you\s+(?:a\s+)?robot\b/i.test(body)) return 'verification';
    if (/请(?:完成|进行|通过|拖动|滑动)[^。\n]{0,20}(?:验证|滑块|captcha)|向右滑动|按住滑块|拖动滑块|滑块验证/i.test(body)) return 'slider';
    return null;
}

/**
 * Qwen keeps a hidden `_____tmd_____/punish` WAF iframe in the DOM even after
 * the slider has been solved. Its URL still matches detectCaptchaSignal(), so
 * it must be filtered before it can raise a captcha popup. Only /punish is
 * treated as stale: a live challenge still uses /report or slider markers.
 */
export function isStaleWafPunishFrameUrl(url = '') {
    const text = String(url || '');
    if (!text) return false;
    let pathname = text;
    try {
        pathname = new URL(text).pathname;
    } catch { /* relative/malformed URL: match the raw text */ }
    return /\/_____tmd_____\/punish(?:\/|[?#]|$)/i.test(pathname);
}

/**
 * Require the same signal on consecutive polls before notifying the user or
 * waiting for a solve; a single DOM/URL flicker must not trigger a popup.
 * Returns a fresh state {signal, count, stable}; `count` is the number of
 * repeat polls after the first sighting (0 on first sight, null or a changed
 * signal), and `stable` means `count + 1 >= required` consecutive sightings.
 */
export function advanceCaptchaSignalDebounce(state = {}, signal = null, required = 2) {
    const need = Math.max(1, Number(required) || 1);
    if (!signal) return { signal: null, count: 0, stable: false };
    const sameSignal = signal === (state?.signal ?? null);
    const count = sameSignal ? (Number(state?.count) || 0) + 1 : 0;
    return { signal, count, stable: count + 1 >= need };
}

/**
 * A WAF rejection is a silent, non-interactive answer to a blocked request:
 * `FAIL_SYS_*` / `RGV587` codes and a `_____tmd_____/punish` redirect (usually
 * inside `data.url`). No captcha is rendered in the tab, so this must NEVER
 * become a desktop popup or a `verification:true` error (gotcha #52) - it
 * gets a bounded silent retry instead. A live /report challenge or explicit
 * verification text is a real challenge, not a rejection.
 */
export function isWafRejectionResponse(response = {}) {
    if (!response) return false;
    if (response.captcha === true || response.verification === true) return false;
    const text = [response.errorBody, response.html, response.error, response.statusText]
        .filter(part => typeof part === 'string' && part)
        .join('\n');
    if (!text) return false;
    // A live challenge pointer wins over the rejection markers.
    if (/_____tmd_____\/report/i.test(text)) return false;
    if (isCaptchaChallengeBodyText(text)) return false;
    if (/FAIL_SYS_[A-Z0-9_]+/i.test(text)) return true;
    // No trailing \b: the code appears as `RGV587_ERROR::SM::...`.
    if (/RGV587/i.test(text)) return true;
    if (/_____tmd_____\/punish/i.test(text)) return true;
    // The redirect may only exist as a structured data.url (raw text checks
    // above already ran on it, this is the belt-and-braces path).
    try {
        const parsed = typeof response.errorBody === 'string' ? JSON.parse(response.errorBody) : null;
        const url = String(parsed?.data?.url || '');
        if (url && isStaleWafPunishFrameUrl(url)) return true;
    } catch { /* not JSON - nothing more to inspect */ }
    return false;
}

/** Bounded silent retry for WAF rejections (mirrors shouldRetryNetworkError). */
export function shouldRetryWafRejection(response, retryCount, maxRetryCount = 3) {
    return isWafRejectionResponse(response) && Number(retryCount) < Number(maxRetryCount);
}

/**
 * Desktop captcha popups are cooldown-gated (qwen-web2api
 * captcha_notify_cooldown_sec): a burst of detections must not spam
 * MessageBoxes. `lastNotifiedAt <= 0` means "never notified"; a cooldown
 * <= 0 disables throttling. Returns true when the popup must be suppressed.
 */
export function isCaptchaNotifyThrottled(lastNotifiedAt = 0, now = Date.now(), cooldownMs = 120_000) {
    const last = Number(lastNotifiedAt);
    const cooldown = Number(cooldownMs);
    if (!Number.isFinite(last) || last <= 0) return false;
    if (!Number.isFinite(cooldown) || cooldown <= 0) return false;
    const at = Number(now);
    if (!Number.isFinite(at)) return false;
    return at - last < cooldown;
}

/** Recognize captcha surfaced as an upstream response instead of a page state. */
export function isCaptchaResponse(response = {}) {
    if (!response) return false;
    if (response.captcha === true || response.verification === true) return true;
    // A silent WAF rejection body (FAIL_SYS_*/punish) is not a challenge the
    // user can solve - it must not produce a popup or a verification flag.
    if (isWafRejectionResponse(response)) return false;
    return Boolean(detectCaptchaSignal({
        html: response.errorBody || response.html || '',
        text: response.error || '',
        title: response.statusText || ''
    }));
}

/**
 * Did this network chunk carry a `data:` frame? A bare keep-alive (`: ping` comment, blank lines, stray fields)
 * only proves the socket is open; it must not push back the idle deadline of a generation that has stopped
 * producing. Same definition the completion grace timer uses. `pendingBuffer` is the unterminated line left from
 * the previous chunk: its continuation belongs to that line (so the tail of a split `data:` line counts, the tail
 * of a split `: ping` does not). A chunk that decodes to '' (a UTF-8 character cut in two) still extends a pending
 * `data:` line, which is real data.
 */
export function hasSseProgress(chunkText, pendingBuffer = '') {
    const segments = String(chunkText || '').split('\n');
    segments[0] = String(pendingBuffer || '') + segments[0];
    return segments.some(segment => segment.trim().startsWith('data:'));
}

/**
 * Drop the optional `/v1` `/v2` segments of an API path (OpenAI-style clients prepend them) and collapse repeated
 * slashes, in the PATHNAME only. The query string is data: `?url=https://cdn.example/output/v2/x.png` must reach
 * the handler untouched (the old one-liner stripped `/v2` and collapsed `//` inside it).
 */
export function stripApiVersion(url) {
    const raw = String(url || '');
    const q = raw.indexOf('?');
    const pathname = q < 0 ? raw : raw.slice(0, q);
    const query = q < 0 ? '' : raw.slice(q);
    return (pathname.replace(/\/v[12](?=\/|$)/g, '').replace(/\/+/g, '/') || '/') + query;
}

const STALE_CHAT_OR_PARENT_RE = /chat(?:_|\s+)(?:(?:is|does)[_\s]+)?not[_\s]+exist|chat[_\s]+not[_\s]+found|parent(?:_?id)?[_\s]*(?:(?:is|does)[_\s]+)?not[_\s]+(?:found|exist)|message[_\s]+not[_\s]+found|record[_\s]+not[_\s]+found/i;

/**
 * Detect upstream failures caused by reusing a deleted/expired Qwen chatId or
 * invalid parentId so sendMessage() can automatically fall back to a fresh chat
 * with full conversation history.
 */
export function isStaleChatOrParentError(response = {}) {
    if (!response || response.quotaLimited) return false;
    const status = Number(response.status);
    if (status === 401 || status === 429) return false;
    const text = [response.error, response.details, response.errorBody]
        .filter(part => typeof part === 'string' && part)
        .join(' ');
    if (/model\s+not\s+found/i.test(text)) return false;
    if (status === 404) return true;
    return text ? STALE_CHAT_OR_PARENT_RE.test(text) : false;
}

/**
 * A "stale chat" verdict that rests ONLY on a bare HTTP 404 (the text says nothing about a chat or
 * parent). It may just as well be a wrong endpoint or a WAF page, so callers should spend at most
 * one fresh-chat retry on it instead of the whole retry budget.
 */
export function isWeakStaleChatSignal(response = {}) {
    if (!isStaleChatOrParentError(response)) return false;
    const text = [response?.error, response?.details, response?.errorBody]
        .filter(part => typeof part === 'string' && part)
        .join(' ');
    return !(text && STALE_CHAT_OR_PARENT_RE.test(text));
}

/** HTTP status to return to an OpenAI client when sendMessage/createChat fails. */
// Deliberately narrow: "too long" / "exceeds maximum" alone also appear in unrelated errors
// (navigation timeouts, file names, retry budgets) that a client cannot fix by compacting.
const CONTEXT_OVERFLOW_RE = /range of input length|input length|context[ _]length|maximum context|context window|(?:input|prompt|context|conversation)\b.{0,20}\btoo (?:long|large)|\btoo (?:long|large)\b.{0,20}\b(?:input|prompt|context)|token limit|exceeds? (?:the )?max(?:imum)? (?:input|prompt|context|token)/i;

/**
 * Upstream rejected the prompt because it is too large. The client can fix this by
 * compacting, so it must see a 400 `context_length_exceeded`, not a generic 500.
 * Quota (429), auth (401) and explicit quotaLimited results are never overflow.
 */
export function isContextOverflowError(result = {}) {
    if (!result || result.quotaLimited) return false;
    const status = Number(result.status);
    if (status === 401 || status === 429) return false;
    const text = [result.error, result.details, result.errorBody]
        .filter(part => typeof part === 'string' && part)
        .join(' ');
    return text ? CONTEXT_OVERFLOW_RE.test(text) : false;
}

export function errorResponseStatus(result = {}) {
    if (isContextOverflowError(result)) return 400;
    const status = Number(result?.status);
    return Number.isFinite(status) && status >= 400 ? status : 500;
}

/** OpenAI error.type for an upstream failure result (used by both SSE and JSON paths). */
export function errorTypeForResult(result = {}) {
    if (result?.quotaLimited || errorResponseStatus(result) === 429) return 'rate_limit_error';
    if (isContextOverflowError(result)) return 'invalid_request_error';
    return 'server_error';
}

/** OpenAI error.code for an upstream failure result (null when there is no specific code). */
export function errorCodeForResult(result = {}) {
    return isContextOverflowError(result) ? 'context_length_exceeded' : null;
}

/** Build the HTTP status and JSON error body for non-streaming chat endpoints. */
export function nonStreamErrorBody(result = {}) {
    const status = errorResponseStatus(result);
    return {
        status,
        body: {
            error: {
                message: result?.error || 'Request failed',
                type: errorTypeForResult(result),
                ...(errorCodeForResult(result) ? { code: errorCodeForResult(result) } : {}),
                ...(status !== 500 ? { status } : {})
            }
        }
    };
}

/**
 * HTTP status + JSON body for a failed image/video request. Same status / error-type mapping as chat completions
 * (a 429 quota limit stays a 429 `rate_limit_error`, context overflow stays a 400), on top of the endpoints' legacy
 * `{ error: <label>, message, details }` shape so existing clients keep working.
 */
export function mediaErrorBody(result = {}, label = 'Request failed') {
    const status = errorResponseStatus(result);
    const code = errorCodeForResult(result);
    return {
        status,
        body: {
            error: label,
            message: result?.error || 'Request failed',
            type: errorTypeForResult(result),
            ...(code ? { code } : {}),
            ...(status !== 500 ? { status } : {}),
            ...(result?.quotaLimited ? { quota_limited: true } : {}),
            ...(result?.details !== undefined ? { details: result.details } : {}),
            ...(result?.task_id ? { task_id: result.task_id } : {})
        }
    };
}

/**
 * The image URL of a Qwen Chat image reply. `extracted` is what the media extractor found; the message text only counts
 * when it IS a URL - a refusal such as "sorry, I cannot generate this image" is not an image.
 */
export function pickImageUrl(extracted, content) {
    const isUrl = (v) => typeof v === 'string' && (/^https?:\/\/\S+$/i.test(v.trim()) || /^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+$/i.test(v.trim()));
    if (isUrl(extracted)) return extracted.trim();
    if (isUrl(content)) return content.trim();
    return null;
}

/**
 * A "successful" completion that carries nothing: no text and no tool call (native, parsed or normalized).
 * Handing that to the client yields an empty assistant message, and an agent loop stops without a word.
 */
export function isEmptyAnswer(data) {
    if (!data || typeof data !== 'object') return false;
    const content = data.choices?.[0]?.message?.content;
    if (typeof content === 'string' && content.trim()) return false;
    if (Array.isArray(content) && content.length > 0) return false;
    for (const key of ['native_tool_calls', 'tool_calls_normalized', 'tool_calls']) {
        if (Array.isArray(data[key]) && data[key].length > 0) return false;
    }
    if (Array.isArray(data.choices?.[0]?.message?.tool_calls) && data.choices[0].message.tool_calls.length > 0) return false;
    return true;
}

/** OpenAI finish_reason for a text answer: a token-limit cut stays "length", everything else is "stop". */
export function normalizeFinishReason(raw) {
    return raw === 'length' || raw === 'max_tokens' ? 'length' : 'stop';
}

/** finish_reason of the final streaming chunk for a finished (non-tool-call) completion result. */
export function finishReasonFor(result) {
    return normalizeFinishReason(result?.choices?.[0]?.finish_reason);
}

/** Suppress onReasoning on retries after reasoning chunks have already streamed. */
export function applyRetryReasoningSuppression(options = {}, response = {}) {
    return response?.hasStreamedReasoning ? { ...options, onReasoning: null } : options;
}

/**
 * Chat ownership is decided at sendMessage() entry, BEFORE createChatV2. handleApiError()
 * re-enters sendMessage() with the chat that was just created, so a plain `!chatId`
 * would flip the flag to false and skip cleanup on captcha/in-progress/timeout paths.
 * Keep the prior flag on same-chat retries; an invocation with no chatId always creates
 * (and therefore owns) its chat — including fresh-chat retries started from a
 * client-owned chat.
 */
export function resolveChatOwnership(chatId, priorFlag) {
    if (!chatId) return true;
    return priorFlag === undefined || priorFlag === null ? false : Boolean(priorFlag);
}

/**
 * Pure mirror of routes.js cleanupEphemeralChat()'s delete decision: only hide
 * chatId/parentId from the client when that chat will actually be deleted.
 * `failed` must be computed exactly like the cleanup path (error or no choices).
 */
export function chatIdSurvivesCleanup(result, { autoDeleteAll = false, deleteFailed = false, keepChat = false, isMeta = false } = {}) {
    if (!result?.chatId) return false;
    if (isMeta || keepChat) return true;
    const failed = Boolean(result?.error) || !Array.isArray(result?.choices) || result.choices.length === 0;
    return !shouldDeleteChat({ autoDeleteAll, deleteFailed, failed });
}

/**
 * Decide, in one place, whether a finished chat may be deleted: the cleanup policy
 * (AUTO_DELETE_CHATS=all|failed|off). The post-request cleanup, the idle-eviction handler and the fresh-chat
 * retry all ask this, so a configuration that keeps chats keeps them everywhere.
 */
export function shouldDeleteChat({ autoDeleteAll = false, deleteFailed = false, failed = false } = {}) {
    return Boolean(autoDeleteAll) || (Boolean(deleteFailed) && Boolean(failed));
}

/**
 * Choices for a non-stream completion whose text was cleaned (tool-call fences removed, hallucinated tool
 * results dropped): the client must see exactly the text the session commits and the history stores.
 * The first choice keeps every other field (role, finish_reason, ...) and gets the cleaned content.
 */
export function cleanedCompletionChoices(result, finalContent, finalReasoning = '') {
    const choices = Array.isArray(result?.choices) && result.choices.length > 0 ? result.choices : null;
    if (!choices) {
        return [{
            index: 0,
            message: {
                role: 'assistant',
                content: finalContent,
                ...(finalReasoning ? { reasoning_content: finalReasoning } : {})
            },
            finish_reason: 'stop'
        }];
    }
    return choices.map((choice, i) => (i === 0
        ? { ...choice, message: { ...(choice?.message || {}), role: choice?.message?.role || 'assistant', content: finalContent } }
        : choice));
}

/**
 * A retry on a fresh chat streams a SECOND, different answer. When the client already
 * received real answer text from this attempt it cannot be taken back, so retrying would
 * glue the new answer onto the old one. (Collect-only requests reset hasStreamedChunks to
 * false in executeApiRequest: the client saw nothing there, so they stay retryable.)
 */
export function retryWouldDuplicateOutput(response) {
    return Boolean(response) && response.hasStreamedChunks === true;
}

/** Promise that resolves when `signal` aborts (never, without a signal); dispose() detaches. */
export function abortSignalPromise(signal) {
    if (!signal) return { promise: new Promise(() => {}), dispose() {} };
    if (signal.aborted) return { promise: Promise.resolve(), dispose() {} };
    let onAbort;
    const promise = new Promise(resolve => {
        onAbort = () => resolve();
        signal.addEventListener('abort', onAbort, { once: true });
    });
    return { promise, dispose: () => signal.removeEventListener('abort', onAbort) };
}

/**
 * Forward a client Stop into the completion fetch running INSIDE the Qwen tab.
 * The in-page code registers its AbortController in window.__proxyAborts[abortId];
 * without this the fetch keeps running (and Qwen keeps generating) after the client left.
 * Returns dispose(): call it once the in-page fetch has settled.
 */
export function forwardAbortToBrowserFetch(page, abortId, signal) {
    if (!page || !abortId || !signal) return () => {};
    let active = true;
    const fire = () => {
        if (!active) return;
        (async () => {
            try {
                await page.evaluate((id) => {
                    const registry = window.__proxyAborts;
                    const controller = registry && registry[id];
                    if (controller) {
                        controller.__proxyClientAborted = true;
                        controller.abort();
                    }
                    return Boolean(controller);
                }, abortId);
            } catch { /* page or frame is gone: nothing left to cancel */ }
        })();
    };
    if (signal.aborted) fire();
    else signal.addEventListener('abort', fire, { once: true });
    return () => {
        active = false;
        signal.removeEventListener('abort', fire);
    };
}
