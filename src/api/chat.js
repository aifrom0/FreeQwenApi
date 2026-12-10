import { getBrowserContext, getAuthenticationStatus, ensureBrowserConnection } from '../browser/browser.js';
import { checkAuthentication, checkVerification } from '../browser/auth.js';
import { saveAuthToken, loadAuthToken } from '../browser/session.js';
import { isQuotaLimitDelta, quotaLimitMessage } from './quotaLimit.js';
import { classifySseChunkError, classifyJsonErrorBody, rateLimitMessage } from './upstreamErrors.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { logInfo, logError, logWarn, logDebug, logRaw } from '../logger/index.js';
import {
    applyFeatureConfigMode, modeForReasoningEffort, createThinkingAccumulator,
    consumeThinkingDelta, reasoningFromCompletion,
    createSsePhaseState, applySseChoicePhase
} from './reasoning.js';
import {
    createNativeToolCallAccumulator, collectNativeCall, flushNativeToolCalls,
    finalizeParsedToolCalls, toolNames, toolRequiredParams, shouldRetryToolCall,
    forcedToolName,
    softNudgeAllowed,
    isHallucinatedToolResultDrop,
    buildToolNudgeRetry
} from './toolCalls.js';
import {
    isUnauthorizedResult, isUsableRefreshedToken, pickProxyOwnedQwenPage,
    createSingleflight, TOKEN_NATURAL_ROTATION_WAIT_MS, TOKEN_FORCE_RELOAD_POLL_MS
} from './authRecovery.js';
import {
    CAPTCHA_NOTICE, detectCaptchaSignal, isCaptchaResponse, isChatInProgress,
    isProtocolTimeoutError, isNodeStreamTimeout, isRetryableNetworkError,
    shouldRetryNetworkError, applyRetryReasoningSuppression, resolveChatOwnership,
    isStaleWafPunishFrameUrl, advanceCaptchaSignalDebounce, isCaptchaChallengeBodyText,
    isWafRejectionResponse, shouldRetryWafRejection, isCaptchaVisibleBox,
    isCaptchaNotifyThrottled, retryWouldDuplicateOutput, abortSignalPromise, forwardAbortToBrowserFetch, shouldDeleteChat, normalizeFinishReason, isEmptyAnswer,
    isStaleChatOrParentError, isWeakStaleChatSignal, hasSseProgress
} from './resilience.js';
import { sendDesktopNotification } from '../utils/notify.js';
import { resolveRequestedModel } from './modelMapping.js';
import crypto from 'crypto';
import {
    CHAT_API_URL, CREATE_CHAT_URL, CHAT_PAGE_URL, TASK_STATUS_URL,
    PAGE_TIMEOUT, RETRY_DELAY, PAGE_POOL_SIZE, USER_AGENT,
    NODE_STREAM_TIMEOUT_MS, SSE_COMPLETION_GRACE_MS,
    DEFAULT_MODEL, MAX_RETRY_COUNT,
    TASK_POLL_MAX_ATTEMPTS, TASK_POLL_INTERVAL,
    CAPTCHA_POLL_INTERVAL_MS, CAPTCHA_WAIT_TIMEOUT_MS, CAPTCHA_NOTIFY_COOLDOWN_MS,
    CAPTCHA_WAIT_NONSTREAM_MS, TOOL_SOFT_NUDGE, AUTO_DELETE_CHATS, DELETE_FAILED_CHATS
} from '../config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MODELS_FILE = path.join(__dirname, '..', 'AvailableModels.txt');
const AUTH_KEYS_FILE = path.join(__dirname, '..', 'Authorization.txt');

let authToken = null;
let availableModels = null;
let authKeys = null;
let authKeysMtimeMs = null;




const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function withTimeout(promise, ms, fallback = null) {
    return Promise.race([
        Promise.resolve(promise).catch(() => fallback),
        delay(ms).then(() => fallback)
    ]);
}

let lastCaptchaNotifyAt = 0;

// Desktop popups are cooldown-gated (CAPTCHA_NOTIFY_COOLDOWN_MS): a burst of
// detections must not spam MessageBoxes. Every detection is still logged with
// its source; only the popup is suppressed inside the cooldown window
// (qwen-web2api notify_captcha semantics).
function notifyCaptcha(signal = 'verification', source = 'unknown') {
    const now = Date.now();
    logWarn(`[captcha] requires user action (${signal}) source=${source}`);
    if (isCaptchaNotifyThrottled(lastCaptchaNotifyAt, now, CAPTCHA_NOTIFY_COOLDOWN_MS)) {
        logWarn(`[captcha] desktop notification suppressed by cooldown (${CAPTCHA_NOTIFY_COOLDOWN_MS}ms) source=${source}`);
        return;
    }
    lastCaptchaNotifyAt = now;
    try {
        sendDesktopNotification('FreeQwenApi - captcha needs solving', CAPTCHA_NOTICE);
    } catch (e) {
        logWarn(`Could not send desktop notification: ${e.message}`);
    }
}

// WAF rejection bodies embed x5secdata query tokens: strip them before the
// excerpt reaches the log.
function wafRejectionExcerpt(response = {}) {
    const raw = String(response?.errorBody || response?.error || response?.statusText || '');
    return raw
        .replace(/https?:\/\/[^\s"'\\]+/g, (url) => `${url.split('?')[0]}?…`)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200);
}

// Qwen keeps a 0x0 `baxia-dialog-content` iframe (_____tmd_____/punish) in the
// DOM even AFTER the slider is solved. A hidden frame must never count as an
// active captcha, otherwise waitForCaptchaClear() spins until timeout and the
// client hangs despite the user having solved it.
async function isVisibleFrame(frame, { requirePositive = false } = {}) {
    if (typeof frame?.frameElement !== 'function') return !requirePositive;
    const timedOut = Symbol('timeout');
    try {
        const element = await Promise.race([
            frame.frameElement().catch(() => null),
            delay(1200).then(() => timedOut)
        ]);
        // Inconclusive: normal frames stay conservative (active captcha must
        // not be missed), but a stale /punish iframe needs positive proof.
        if (element === timedOut) return !requirePositive;
        if (!element) return false; // detached / already removed
        const box = await Promise.race([
            element.boundingBox().catch(() => null),
            delay(1200).then(() => timedOut)
        ]);
        if (box === timedOut) return !requirePositive;
        if (!box) return false; // 0x0 / hidden - stale WAF dialog
        return isCaptchaVisibleBox(box);
    } catch {
        return !requirePositive; // cannot inspect it - only trust positive proof for /punish
    }
}

async function readCaptchaSignal(page) {
    if (!page) return null;

    // Slider captchas normally live in an iframe; check the page AND *visible*
    // frames only (URLs first - cheap and works even when frame JS is blocked).
    let frames = [];
    try {
        frames = typeof page.frames === 'function' ? page.frames() : [];
    } catch { /* page closing */ }
    const visibleFrames = [];
    const frameUrls = new Map();
    for (const frame of frames) {
        if (frame === page.mainFrame?.()) continue;
        const frameUrl = typeof frame.url === 'function' ? (frame.url() || '') : '';
        // A leftover 0x0 /punish iframe is not an active captcha. Require an
        // actually visible box for it; other frames keep the conservative path.
        const requirePositive = isStaleWafPunishFrameUrl(frameUrl);
        if (await isVisibleFrame(frame, { requirePositive })) {
            visibleFrames.push(frame);
            frameUrls.set(frame, frameUrl);
        }
    }
    for (const frame of visibleFrames) {
        const fromUrl = detectCaptchaSignal({ url: frameUrls.get(frame) || '' });
        if (fromUrl) return fromUrl;
    }
    const pageUrl = typeof page.url === 'function' ? (page.url() || '') : '';
    const fromPageUrl = detectCaptchaSignal({ url: pageUrl });
    if (fromPageUrl) return fromPageUrl;

    const title = await withTimeout(typeof page.title === 'function' ? page.title() : null, 1500);
    const fromTitle = detectCaptchaSignal({ title: title || '' });
    if (fromTitle) return fromTitle;

    // Markers like `nc_1_nocaptcha` are id/class names, never innerText. Query
    // *visible* elements and require a captcha-sized box (>= 40x24, ported
    // from qwen-web2api bridge.js) so preloaded/hidden SDK containers and tiny
    // badges don't fire. Challenge text is read ONLY from visible dialog/modal
    // nodes: the page body legitimately contains chat titles mentioning
    // captcha ("Baxia Slider Captcha Solver").
    let attrsText = '';
    let dialogText = '';
    try {
        const dom = await withTimeout(page.evaluate(() => {
            const attrsOut = [];
            const visible = (el) => {
                try {
                    const r = el.getBoundingClientRect();
                    return r.width > 1 && r.height > 1;
                } catch { return false; }
            };
            // qwen-web2api bridge.js captchaSignal(): captcha elements must be
            // at least 40x24 or they are not a user-solvable challenge.
            const captchaSized = (el) => {
                try {
                    const r = el.getBoundingClientRect();
                    return r.width >= 40 && r.height >= 24;
                } catch { return false; }
            };
            const marker = /captcha|baxia|nc_1_|_____tmd_____|slider|安全验证|滑块|拖动滑块|向右滑动|按住滑块/i;
            for (const el of document.querySelectorAll('iframe,div,span,section')) {
                if (!captchaSized(el)) continue;
                const attrs = [el.id, typeof el.className === 'string' ? el.className : '', el.getAttribute('src') || '']
                    .filter(Boolean).join(' ');
                if (marker.test(attrs)) attrsOut.push(attrs.slice(0, 300));
            }
            // Challenge text lives only in dialogs/modals (qwen-web2api), never
            // in the whole (short) page body.
            const dialogOut = [];
            for (const el of document.querySelectorAll('[role="dialog"], [class*="modal" i]')) {
                if (!visible(el)) continue;
                const t = String(el.innerText || '').replace(/\s+/g, ' ').trim();
                if (t) dialogOut.push(t.slice(0, 300));
            }
            return { attrs: attrsOut.join('\n'), dialogs: dialogOut.join('\n') };
        }), 1500, { attrs: '', dialogs: '' });
        attrsText = dom?.attrs || '';
        dialogText = dom?.dialogs || '';
    } catch { /* page may be navigating */ }
    const fromDom = detectCaptchaSignal({ text: attrsText });
    if (fromDom) return fromDom;
    // Dialog/modal text is checked ONLY with the strict helper: a visible
    // history/search dialog can contain chat titles like "Baxia Slider Captcha
    // Solver", and the broad detector would match bare `captcha`/`baxia`
    // (gotcha #47). The broad detector stays on URL/title/attributes/HTML.
    // Real challenge phrases ("slide to verify", "are you a robot") are
    // covered by the strict helper.
    const fromDialog = isCaptchaChallengeBodyText(dialogText);
    if (fromDialog) return fromDialog;

    // Finally inspect *visible* iframe documents (cross-origin is fine via CDP).
    for (const frame of visibleFrames) {
        let frameText = '';
        try {
            frameText = await withTimeout(frame.evaluate(() => {
                const html = document.documentElement?.outerHTML || '';
                return html.slice(0, 100000);
            }), 1200, '');
        } catch { /* frame gone or blocked */ }
        const fromFrame = detectCaptchaSignal({ text: frameText });
        if (fromFrame) return fromFrame;
    }
    return null;
}

// A single flash of a captcha-shaped DOM/URL must not raise a desktop popup.
const CAPTCHA_STABLE_POLLS = 2;

// Poll the Qwen tab while a request is in flight. A captcha normally kills the
// browser fetch silently; detecting it here lets us alert the user immediately
// instead of letting the client hit a 120s protocol timeout.
function startCaptchaWatcher(page, onDetected) {
    let timer = null;
    let stopped = false;
    let ticking = false;
    let debounce = { signal: null, count: 0, stable: false };
    let resolveDetected = null;
    const detected = new Promise(resolve => { resolveDetected = resolve; });

    const tick = async () => {
        if (stopped || ticking) return;
        ticking = true;
        try {
            const signal = await readCaptchaSignal(page);
            if (stopped) return;
            debounce = advanceCaptchaSignalDebounce(debounce, signal, CAPTCHA_STABLE_POLLS);
            if (!debounce.stable) return;
            stopped = true;
            if (timer) clearInterval(timer);
            notifyCaptcha(debounce.signal, 'watcher');
            if (typeof onDetected === 'function') {
                try {
                    onDetected(debounce.signal);
                } catch (e) {
                    logWarn(`Captcha client notice failed: ${e.message}`);
                }
            }
            resolveDetected(debounce.signal);
        } finally {
            ticking = false;
        }
    };

    timer = setInterval(() => { tick(); }, CAPTCHA_POLL_INTERVAL_MS);
    if (typeof timer.unref === 'function') timer.unref();
    return {
        promise: detected,
        stop: () => { stopped = true; if (timer) clearInterval(timer); }
    };
}

// Preflight must not add a poll delay to every request: only confirm a signal
// that was actually seen, with one extra poll (no signal -> immediate null).
async function readStableCaptchaSignal(page) {
    let state = advanceCaptchaSignalDebounce({}, await readCaptchaSignal(page), CAPTCHA_STABLE_POLLS);
    if (!state.signal || state.stable) return state.stable ? state.signal : null;
    await delay(CAPTCHA_POLL_INTERVAL_MS);
    state = advanceCaptchaSignalDebounce(state, await readCaptchaSignal(page), CAPTCHA_STABLE_POLLS);
    return state.stable ? state.signal : null;
}

// Stream clients receive the captcha notice chunk and can keep waiting. Non-stream
// clients get nothing until the very end and usually time out long before the
// full wait, so they wait less (CAPTCHA_WAIT_NONSTREAM_MS).
function captchaWaitMs(options = {}) {
    return typeof options.onCaptcha === 'function'
        ? CAPTCHA_WAIT_TIMEOUT_MS
        : Math.min(CAPTCHA_WAIT_TIMEOUT_MS, CAPTCHA_WAIT_NONSTREAM_MS);
}

async function waitForCaptchaClear(page, timeoutMs = CAPTCHA_WAIT_TIMEOUT_MS, abortSignal = null) {
    logInfo(`Waiting for captcha to be solved (max ${Math.round(timeoutMs / 1000)}s)`);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (abortSignal?.aborted) {
            logInfo('Client disconnected while waiting for captcha; giving up the wait');
            return false;
        }
        const signal = await readCaptchaSignal(page);
        if (!signal) {
            logInfo('Captcha cleared; resuming request');
            return true;
        }
        await delay(CAPTCHA_POLL_INTERVAL_MS);
    }
    logWarn(`Captcha still present after ${Math.round(timeoutMs / 1000)}s`);
    return false;
}

// Captcha wait while creating a chat: same contract as the preflight wait in sendMessage. Stream clients get the
// notice chunk, Stop ends the wait (the tab goes back to the pool), and the wait length follows the caller.
async function waitForCreateChatCaptcha(page, options = {}) {
    if (typeof options.captchaNotify === 'function') {
        try { options.captchaNotify(CAPTCHA_NOTICE); } catch { /* client already gone */ }
    }
    const waitMs = Number.isFinite(options.captchaWaitMs) && options.captchaWaitMs > 0
        ? options.captchaWaitMs
        : CAPTCHA_WAIT_TIMEOUT_MS;
    return waitForCaptchaClear(page, waitMs, options.signal || null);
}

// --- Page helpers ----------------------------------------------------------

async function getPage(context) {
    if (context && typeof context.newPage === 'function') {
        return await context.newPage();
    }

    if (context && typeof context.goto === 'function') {
        // If a Puppeteer Page was passed, don't reuse it as a worker:
        // create a separate tab from the same browser to avoid races
        // and accidental closing of the base page.
        if (typeof context.browser === 'function') {
            try {
                const browser = context.browser();
                if (browser && typeof browser.newPage === 'function') {
                    return await browser.newPage();
                }
            } catch (error) {
                logWarn(`Failed to create new page from current context: ${error.message}`);
            }
        }

        if (typeof context.isClosed === 'function' && context.isClosed()) {
            throw new Error('Base browser page is closed');
        }

        return context;
    }

    throw new Error('Invalid context: not a Puppeteer instance, not a Playwright context');
}

// Ad-hoc CDP tabs created by pagePool are routinely served a slider captcha by
// Qwen's WAF. An already-open healthy tab carries the same real session without
// adding a new browser target, so prefer it as the fetch worker. The proxy only
// runs page.evaluate(fetch(...)) there - it never navigates or closes that tab.
const CAPTCHA_SELECTOR = '#nc_1_nocaptcha, .nc_scale, [id*="nocaptcha"], iframe[src*="_____tmd_____"]';

async function isHealthyQwenPage(page) {
    try {
        if (!page || page.isClosed()) return false;
        const url = page.url();
        if (!url.includes('chat.qwen.ai') || url.includes('_____tmd_____')) return false;
        // A frozen tab must not cost a full protocolTimeout (5 min) just to
        // decide whether it is healthy.
        return await withTimeout(page.evaluate((selector) => {
            if (document.querySelector(selector)) return false;
            if ((document.body?.innerText || '').includes('Access Verification')) return false;
            try { return Boolean(localStorage.getItem('token')); } catch { return true; }
        }, CAPTCHA_SELECTOR), 5_000, false);
    } catch {
        return false;
    }
}

async function findHealthyQwenPage(context, excludePages) {
    const baseContext = getBrowserContext() || context;
    const browser = (baseContext && typeof baseContext.browser === 'function')
        ? baseContext.browser()
        : (baseContext && typeof baseContext.pages === 'function' ? baseContext : null);
    if (!browser || typeof browser.pages !== 'function') return null;

    // Include baseContext: in CDP mode it is the tab opened at startup, which
    // is exactly the healthy session tab. It is never closed by releasePage().
    const excluded = new Set(excludePages);
    const candidates = (await browser.pages()).filter(page => !excluded.has(page));
    const score = (page) => (page.url().includes('/c/') ? 1 : 0);
    candidates.sort((a, b) => score(b) - score(a));

    for (const candidate of candidates) {
        if (await isHealthyQwenPage(candidate)) return candidate;
    }
    return null;
}

export const pagePool = {
    pages: [],
    borrowed: new Map(), // shared tab -> number of requests currently using it
    maxSize: PAGE_POOL_SIZE,

    async getPage(context) {
        await ensureBrowserConnection();
        const baseContext = getBrowserContext() || context;
        while (this.pages.length > 0) {
            const page = this.pages.pop();
            try {
                if (page === baseContext) {
                    logWarn('Base page should not be in pool, skipping');
                    continue;
                }
                if (page.isClosed()) {
                    logWarn('Page from pool is closed, skipping');
                    continue;
                }
                const ready = await withTimeout(page.evaluate(() => document.readyState), 15_000, null);
                if (ready === null) throw new Error('Pooled page health check timed out');
                return page;
            } catch (e) {
                logWarn(`Page from pool is stale (${e.message?.substring(0, 60)}), creating new`);
                if (page !== baseContext) {
                    try { await page.close(); } catch { /* already dead */ }
                }
            }
        }

        // Borrow a healthy tab that is already open before spawning a fresh
        // target - new targets are what Qwen's WAF challenges with a captcha.
        const shared = await findHealthyQwenPage(baseContext, this.pages);
        if (shared) {
            this.borrowed.set(shared, (this.borrowed.get(shared) || 0) + 1);
            logInfo('Reusing existing healthy Qwen tab for API requests');
            return shared;
        }

        const newPage = await getPage(baseContext);
        await newPage.goto(CHAT_PAGE_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT });

        if (!authToken) {
            try {
                authToken = await newPage.evaluate(() => localStorage.getItem('token'));
                logInfo('Auth token obtained from browser');
                if (authToken) {
                    saveAuthToken(authToken);
                }
            } catch (e) {
                logError('Error getting auth token', e);
            }
        }

        return newPage;
    },

    releasePage(page) {
        try {
            if (page.isClosed()) return;
        } catch { return; }

        if (this.borrowed.has(page)) {
            // Owned by the UI - never close it or push it into the worker pool.
            const remaining = this.borrowed.get(page) - 1;
            if (remaining > 0) this.borrowed.set(page, remaining);
            else this.borrowed.delete(page);
            return;
        }

        const baseContext = getBrowserContext();
        if (page === baseContext) {
            // Base page is kept separately from the pool.
            return;
        }

        if (this.pages.length < this.maxSize) {
            this.pages.push(page);
        } else {
            page.close().catch(e => logError('Error closing page', e));
        }
    },

    async clear() {
        const baseContext = getBrowserContext();
        for (const page of this.pages) {
            if (page === baseContext || this.borrowed.has(page)) continue;
            try { await page.close(); } catch (e) {
                logError('Error closing page in pool', e);
            }
        }
        this.pages = [];
        this.borrowed.clear();
    }
};

// --- Task polling ----------------------------------------------------------

const POLL_ABORTED = Object.freeze({ success: false, status: 'aborted', aborted: true, error: 'Client disconnected' });

// Sleeps `ms`, but wakes up the moment the client leaves.
function abortableDelay(ms, signal) {
    if (!signal) return delay(ms);
    return new Promise((resolve) => {
        if (signal.aborted) return resolve();
        const timer = setTimeout(done, ms);
        function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
        signal.addEventListener('abort', done, { once: true });
    });
}

export async function pollTaskStatus(taskId, page, token, maxAttempts = TASK_POLL_MAX_ATTEMPTS, interval = TASK_POLL_INTERVAL, { signal = null } = {}) {
    logInfo(`Starting task status polling: ${taskId}`);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (signal?.aborted) return { ...POLL_ABORTED };
        const abortId = signal ? `poll-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}` : null;
        const disposeAbort = forwardAbortToBrowserFetch(page, abortId, signal);
        try {
            const statusUrl = `${TASK_STATUS_URL}/${taskId}`;

            const result = await page.evaluate(async (data) => {
                const abortCtl = new AbortController();
                if (data.abortId) {
                    window.__proxyAborts = window.__proxyAborts || {};
                    window.__proxyAborts[data.abortId] = abortCtl;
                }
                try {
                    const response = await fetch(data.url, {
                        method: 'GET',
                        headers: {
                            'Authorization': `Bearer ${data.token}`,
                            'Accept': 'application/json'
                        },
                        signal: abortCtl.signal
                    });
                    if (!response.ok) {
                        return { success: false, status: response.status, error: await response.text() };
                    }
                    return { success: true, data: await response.json() };
                } catch (e) {
                    return { success: false, error: e.toString() };
                } finally {
                    if (data.abortId && window.__proxyAborts) delete window.__proxyAborts[data.abortId];
                }
            }, { url: statusUrl, token, abortId });
            if (signal?.aborted) return { ...POLL_ABORTED };

            if (!result.success) {
                logWarn(`Error checking status (attempt ${attempt}/${maxAttempts}): ${result.error}`);
                if (attempt < maxAttempts) await abortableDelay(interval, signal);
                continue;
            }

            const taskData = result.data;
            const taskStatus = taskData.task_status || taskData.status || 'unknown';
            logDebug(`Task status (${attempt}/${maxAttempts}): ${taskStatus}`);

            if (taskStatus === 'completed' || taskStatus === 'success') {
                logInfo('Task completed successfully');
                return { success: true, status: 'completed', data: taskData };
            }

            if (taskStatus === 'failed' || taskStatus === 'error') {
                logError('Task failed with error');
                return { success: false, status: 'failed', error: taskData.error || taskData.message || 'Task failed with error', data: taskData };
            }

            if (attempt < maxAttempts) await abortableDelay(interval, signal);
        } catch (error) {
            if (signal?.aborted) return { ...POLL_ABORTED };
            logError(`Error polling task (attempt ${attempt}/${maxAttempts})`, error);
            if (attempt < maxAttempts) await abortableDelay(interval, signal);
        } finally {
            disposeAbort();
        }
    }
    if (signal?.aborted) return { ...POLL_ABORTED };

    logError(`Polling limit reached (${maxAttempts}) for task ${taskId}`);
    return { success: false, status: 'timeout', error: 'Task polling timeout exceeded' };
}

// --- Token extraction ------------------------------------------------------

export async function extractAuthToken(context, forceRefresh = false) {
    if (authToken && !forceRefresh) return authToken;

    try {
        const page = await getPage(context);
        const shouldClosePage = page !== context;
        try {
            await page.goto(CHAT_PAGE_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT });
            await delay(RETRY_DELAY);

            const newToken = await page.evaluate(() => localStorage.getItem('token'));
            if (shouldClosePage) await page.close();

            if (newToken) {
                authToken = newToken;
                logInfo('Auth token successfully extracted');
                saveAuthToken(authToken);
                return authToken;
            }
            logError('Auth token not found in browser');
            return null;
        } catch (error) {
            if (shouldClosePage) await page.close().catch(() => {});
            throw error;
        }
    } catch (error) {
        logError('Error extracting auth token', error);
        return null;
    }
}

// --- Models & keys from files ----------------------------------------------

let availableModelsMtimeMs = null;

export function getAvailableModelsFromFile() {
    try {
        if (!fs.existsSync(MODELS_FILE)) {
            logError(`Models file not found: ${MODELS_FILE}`);
            return [DEFAULT_MODEL];
        }
        // `npm run models:sync` rewrites the file at runtime; refresh the cache
        // whenever its mtime changes instead of serving a stale model list.
        const mtimeMs = fs.statSync(MODELS_FILE).mtimeMs;
        if (availableModels && mtimeMs === availableModelsMtimeMs) return availableModels;

        const models = fs.readFileSync(MODELS_FILE, 'utf8')
            .split('\n')
            .map(l => l.trim())
            .filter(l => l && !l.startsWith('#'));

        availableModels = models;
        availableModelsMtimeMs = mtimeMs;
        logInfo('===== AVAILABLE MODELS =====');
        models.forEach(m => logInfo(`- ${m}`));
        logInfo('============================');
        return models;
    } catch (error) {
        logError('Error reading models file', error);
        return [DEFAULT_MODEL];
    }
}

function getAuthKeysFromFile() {
    try {
        if (!fs.existsSync(AUTH_KEYS_FILE)) {
            const template = `# API keys file for the proxy
# --------------------------------------------
# This file lists tokens that the proxy will
# treat as "valid".
# One key - one line without spaces.
#
# 1) Want to DISABLE authorization entirely?
#    Leave the file empty - the server will stop
#    checking the Authorization header.
#
# 2) Want to grant access to multiple people?
#    Write each key on a separate line:
#      d35ab3e1-a6f9-4d...
#      f2b1cd9c-1b2e-4a...
#
# Empty lines and lines starting with "#"
# are ignored.`;
            try {
                fs.writeFileSync(AUTH_KEYS_FILE, template, { encoding: 'utf8', flag: 'wx' });
                logInfo(`Created keys template file: ${AUTH_KEYS_FILE}`);
            } catch (e) {
                logError('Failed to create Authorization.txt template', e);
            }
            return [];
        }
        return fs.readFileSync(AUTH_KEYS_FILE, 'utf8')
            .split('\n')
            .map(l => l.trim())
            .filter(l => l && !l.startsWith('#'));
    } catch (error) {
        logError('Error reading auth keys file', error);
        return [];
    }
}

export function isValidModel(modelName) {
    // Always go through the mtime-cached reader: /models and /health must not
    // serve a stale list after `npm run models:sync` at runtime.
    return getAvailableModelsFromFile().includes(modelName);
}

export function getAllModels() {
    const models = getAvailableModelsFromFile();
    return {
        models: models.map(model => ({
            id: model,
            name: model,
            description: `Model ${model}`
        }))
    };
}

export function getApiKeys() {
    try {
        // Authorization.txt can be edited while the proxy runs. Mirror the
        // model-list mtime cache so edits take effect without a restart — an
        // empty [] must not be cached forever (F4).
        if (!fs.existsSync(AUTH_KEYS_FILE)) {
            authKeys = getAuthKeysFromFile(); // creates the template, returns []
            authKeysMtimeMs = null;
            return authKeys;
        }
        const mtimeMs = fs.statSync(AUTH_KEYS_FILE).mtimeMs;
        if (authKeys && mtimeMs === authKeysMtimeMs) return authKeys;
        authKeys = getAuthKeysFromFile();
        authKeysMtimeMs = mtimeMs;
        return authKeys;
    } catch (error) {
        logError('Error checking auth keys file', error);
        return authKeys || [];
    }
}

// --- sendMessage helper functions ------------------------------------------

function validateAndPrepareMessage(message) {
    if (message === null || message === undefined) {
        return { error: 'Message cannot be empty' };
    }
    if (typeof message === 'string') return { content: message };
    if (Array.isArray(message)) {
        const isValid = message.every(item =>
            (item.type === 'text' && typeof item.text === 'string') ||
            (item.type === 'image' && typeof item.image === 'string') ||
            (item.type === 'file' && typeof item.file === 'string')
        );
        if (!isValid) return { error: 'Invalid structure of composite message' };
        return { content: message };
    }
    return { error: 'Unsupported message format' };
}

// Qwen rotates the short-lived access token in localStorage roughly every
// 15 minutes. A fresh automation tab can be served a stale/long-lived token,
// so always prefer the token from the existing human Qwen tab.
// A tab whose main thread is stuck (e.g. after Stop, while its request is still pending) never answers evaluate():
// without a bound it blocks the read of every healthy tab behind it, and the token never refreshes.
const TAB_TOKEN_READ_TIMEOUT_MS = 1500;

async function readTokenFromPage(page, timeoutMs = TAB_TOKEN_READ_TIMEOUT_MS) {
    let timer = null;
    try {
        return await Promise.race([
            page.evaluate(() => localStorage.getItem('token')),
            new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs); })
        ]).then((token) => {
            if (token === undefined) logWarn(`Qwen tab did not answer within ${timeoutMs}ms; skipping it for the token read`);
            return token || null;
        });
    } catch (e) {
        logWarn(`Could not read token from tab: ${e.message?.substring(0, 80)}`);
        return null;
    } finally {
        clearTimeout(timer);
    }
}

export async function readTokenFromQwenTab(browserContext, { includeOwned = false, timeoutMs = TAB_TOKEN_READ_TIMEOUT_MS } = {}) {
    try {
        const base = getBrowserContext() || browserContext;
        const browser = (base && typeof base.browser === 'function') ? base.browser() : null;
        if (!browser || typeof browser.pages !== 'function') return null;

        const pooled = new Set(pagePool.pages);
        const candidates = (await browser.pages()).filter(page => {
            if (!page || (typeof page.isClosed === 'function' && page.isClosed())) return false;
            const url = page.url();
            if (!url.includes('chat.qwen.ai')) return false;
            // Default: prefer a human tab, which is where Qwen's own UI rotates
            // the token. After a forced reload the proxy-owned tab is also a
            // valid source (localStorage is shared per origin).
            if (!includeOwned && (page === base || pooled.has(page))) return false;
            return true;
        });
        candidates.sort((a, b) => Number(b.url().includes('/c/')) - Number(a.url().includes('/c/')));

        // Ask every tab at once, each with its own deadline, then take the first answer in preference order: one hung tab
        // costs at most `timeoutMs` in total instead of blocking the healthy ones queued behind it.
        const reads = candidates.map(page => readTokenFromPage(page, timeoutMs));
        for (const read of reads) {
            const token = await read;
            if (token) {
                logDebug('Fresh token read from Qwen tab');
                return token;
            }
        }
    } catch (e) {
        logWarn(`Failed to read Qwen tab token: ${e.message?.substring(0, 80)}`);
    }
    return null;
}

function tokenIsFresh(token, skewMs = 30_000) {
    return isUsableRefreshedToken(token, null, Date.now(), skewMs);
}

// Qwen rotates the short-lived token in the tab. When we catch the old one
// just before rotation, wait briefly for the page to install the replacement
// instead of firing a request that is guaranteed to return 401.
async function pollForFreshToken(browserContext, timeoutMs = 12_000, excludeToken = null, includeOwned = false) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const token = await readTokenFromQwenTab(browserContext, { includeOwned });
        // excludeToken prevents an immediate retry with the very token that
        // was just rejected (JWT can still be unexpired after a server-side rotation).
        if (isUsableRefreshedToken(token, excludeToken)) return token;
        await delay(400);
    }
    return null;
}

async function waitForFreshToken(browserContext, timeoutMs = 12_000, excludeToken = null) {
    return pollForFreshToken(browserContext, timeoutMs, excludeToken);
}

// Qwen often installs the replacement token several MINUTES after the old JWT
// expires. Waiting 12s is then guaranteed to fail. Force it: reload a tab the
// proxy owns (never the human's tab) with the token removed so the SPA asks the
// session cookie for a new one, then poll all tabs on the same origin. 75s
// window: observed in prod the SPA can need ~30-60s to mint a new token.
async function forceFreshTokenByReload(browserContext, excludeToken = null, timeoutMs = TOKEN_FORCE_RELOAD_POLL_MS) {
    const base = getBrowserContext() || browserContext;
    const browser = (base && typeof base.browser === 'function') ? base.browser() : null;
    if (!browser || typeof browser.pages !== 'function') return null;

    let target = pickProxyOwnedQwenPage(await browser.pages(), base, pagePool.pages);
    let fallbackPage = null;
    if (!target) {
        // No proxy-owned tab exists (e.g. the pool was cleared). Open a
        // dedicated one instead of reloading the human's tab (finding #6).
        logWarn('No proxy-owned Qwen tab available for token refresh; opening a dedicated tab');
        try {
            fallbackPage = await getPage(base);
            await fallbackPage.goto(CHAT_PAGE_URL, { waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT });
            pagePool.pages.push(fallbackPage);
            target = fallbackPage;
        } catch (e) {
            logWarn(`Could not open Qwen tab for token refresh: ${String(e.message).slice(0, 100)}`);
            if (fallbackPage) {
                const idx = pagePool.pages.indexOf(fallbackPage);
                if (idx !== -1) pagePool.pages.splice(idx, 1);
                await fallbackPage.close().catch(() => {});
            }
            return null;
        }
    }
    try {
        await target.evaluate(() => {
            try { localStorage.removeItem('token'); } catch { /* storage blocked */ }
        });
        await target.reload({ waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT });
        logInfo('Reloaded proxy-owned Qwen tab to refresh token after 401');
    } catch (e) {
        logWarn(`Could not reload Qwen tab for token refresh: ${String(e.message).slice(0, 100)}`);
        if (fallbackPage) {
            const idx = pagePool.pages.indexOf(fallbackPage);
            if (idx !== -1) pagePool.pages.splice(idx, 1);
            await fallbackPage.close().catch(() => {});
        }
        return null;
    }
    const token = await pollForFreshToken(browserContext, timeoutMs, excludeToken, true);
    if (!token) logWarn(`Token refresh poll timed out after ${timeoutMs}ms`);
    if (!token && fallbackPage) {
        const idx = pagePool.pages.indexOf(fallbackPage);
        if (idx !== -1) pagePool.pages.splice(idx, 1);
        await fallbackPage.close().catch(() => {});
    }
    return token;
}

const runTokenRecovery = createSingleflight();

// Shared 401 recovery: give natural rotation a short chance, then force it.
// Singleflight: concurrent/rapid-fire 401s coalesce into one reload+poll so
// they cannot destroy each other's SPA boot (observed 8x retry livelock).
export async function recoverBrowserToken(browserContext, failedToken) {
    return runTokenRecovery(async () => {
        const natural = await pollForFreshToken(browserContext, TOKEN_NATURAL_ROTATION_WAIT_MS, failedToken);
        if (natural) return natural;
        const forced = await forceFreshTokenByReload(browserContext, failedToken, TOKEN_FORCE_RELOAD_POLL_MS);
        if (forced) return forced;
        // A caller may have passed a stale failedToken while another recovery
        // already swapped in a different live token. One cheap re-read avoids
        // returning 401 when a usable token is already there.
        const current = await readTokenFromQwenTab(browserContext, { includeOwned: true });
        return isUsableRefreshedToken(current, null) ? current : null;
    });
}

// Single-account mode: the live Qwen tab is the source of truth. Take its
// freshest token; if it is expiring, wait for the natural rotation. Only fall
// back to the last saved token while it is still fresh, then to a full auth
// check. There is no round-robin / stored-account pool any more.
export async function resolveAuthToken(browserContext) {
    let browserToken = await readTokenFromQwenTab(browserContext);

    if (browserToken && !tokenIsFresh(browserToken)) {
        const refreshed = await waitForFreshToken(browserContext);
        if (refreshed) browserToken = refreshed;
        else {
            logWarn('Browser token is expiring and no fresh token is available yet');
            browserToken = null;
        }
    }

    if (browserToken) {
        authToken = browserToken;
        saveAuthToken(browserToken);
        logInfo('Using fresh browser token');
        return { id: 'browser', token: browserToken, source: 'browser' };
    }

    const stored = loadAuthToken();
    if (stored && tokenIsFresh(stored)) {
        authToken = stored;
        logInfo('Using saved auth token');
        return { id: 'browser', token: stored, source: 'file' };
    }

    if (!getAuthenticationStatus()) {
        logInfo('Checking authentication...');
        const authCheck = await checkAuthentication(browserContext);
        if (!authCheck) return null;
    }

    if (!authToken) {
        logInfo('Getting auth token...');
        authToken = await extractAuthToken(browserContext);
    }

    return authToken ? { id: 'browser', token: authToken, source: 'browser' } : null;
}

function buildChatFeatureConfig(chatType, tools, hasDeclaredTools, reasoningMode) {
    const isVideo = chatType === 't2v';
    const hasCustomTools = Boolean(hasDeclaredTools || (Array.isArray(tools) && tools.length > 0));
    // Mirror the shape of a real Qwen UI request. The web API rejects older
    // hand-built payloads with Internal_Server_Error when these fields are
    // missing (notably version / chatId / parentId).
    const featureConfig = {
        thinking_enabled: true,
        output_schema: 'phase',
        research_mode: 'normal',
        auto_thinking: true,
        thinking_mode: 'Auto',
        thinking_format: 'summary',
        auto_search: hasCustomTools && !isVideo ? false : true
    };
    if (isVideo) {
        featureConfig.auto_search = true;
    }
    // reasoning_effort selects one of Qwen's real UI modes. No mode => the
    // default Auto config above stays byte-for-byte unchanged.
    applyFeatureConfigMode(featureConfig, reasoningMode);
    return featureConfig;
}

export function buildUserMessageNode(messageContent, model, parentId, files, chatType, featureConfig) {
    const userMessageId = crypto.randomUUID();
    const assistantChildId = crypto.randomUUID();
    return {
        id: null,
        fid: userMessageId,
        parentId, parent_id: parentId,
        childrenIds: [assistantChildId],
        role: 'user',
        content: messageContent,
        user_action: 'chat',
        files: files || [],
        timestamp: Math.floor(Date.now() / 1000),
        models: [model],
        model: '',
        chat_type: chatType,
        feature_config: { ...featureConfig },
        extra: { meta: { subChatType: chatType } },
        sub_chat_type: chatType
    };
}

export function buildPayloadV2(messageContent, model, chatId, parentId, files, systemMessage, tools, toolChoice, chatType = 't2t', size = null, reasoningMode = null, hasDeclaredTools = false, historyTurn = null) {
    const isVideo = chatType === 't2v';
    const featureConfig = buildChatFeatureConfig(chatType, tools, hasDeclaredTools, reasoningMode);

    const newMessage = buildUserMessageNode(messageContent, model, parentId, files, chatType, featureConfig);
    const hasPrebuiltNode = Boolean(historyTurn && historyTurn.role === 'user' && typeof historyTurn.fid === 'string' && historyTurn.fid);
    const historyNode = (!parentId && historyTurn)
        ? (hasPrebuiltNode
            ? historyTurn
            : (typeof historyTurn.message === 'string' && historyTurn.message
                ? buildUserMessageNode(historyTurn.message, model, parentId, historyTurn.files || [], chatType, featureConfig)
                : null))
        : null;
    const messagesPayload = historyNode ? [historyNode, newMessage] : [newMessage];

    const payload = {
        stream: !isVideo,
        version: '2.1',
        incremental_output: true,
        chatId,
        parentId: parentId || '',
        chat_id: chatId,
        chat_mode: 'normal',
        model,
        parent_id: parentId,
        messages: messagesPayload,
        timestamp: Math.floor(Date.now() / 1000)
    };

    if (size) payload.size = size;

    if (systemMessage) {
        payload.system_message = systemMessage;
        logDebug(`System message: ${systemMessage.substring(0, 100)}${systemMessage.length > 100 ? '...' : ''}`);
    }
    if (tools && Array.isArray(tools) && tools.length > 0) {
        payload.tools = tools;
        payload.tool_choice = toolChoice || 'auto';
    }

    return payload;
}

function parseNonSseCompletionBody(body) {
    try {
        const parsed = JSON.parse(body);
        const classified = classifyJsonErrorBody(parsed, isQuotaLimitDelta);
        if (classified) {
            return { success: false, ...classified, errorBody: body };
        }

        if (parsed.choices || parsed.id || (parsed.success === true && parsed.data)) {
            return { success: true, isTask: false, data: parsed };
        }
    } catch {
        // Ignore parse errors here and return a generic failure below.
    }

    return { success: false, error: 'Unexpected non-SSE 200 response', errorBody: body };
}

export async function executeApiRequestWithNodeStreaming(apiUrl, payload, token, onChunk, onReasoning = null, options = {}) {
    // Declared outside try: the catch below must be able to report whether any
    // answer chunk or reasoning chunk was already delivered, even when fetch/parse throws early.
    let hasStreamedChunks = false;
    let fullReasoning = '';
    const completionGraceMs = Number.isFinite(options.completionGraceMs) && options.completionGraceMs > 0
        ? options.completionGraceMs
        : SSE_COMPLETION_GRACE_MS;
    // `idleTimeoutMs` lets tests (and callers) use a shorter deadline than NODE_STREAM_TIMEOUT_MS.
    const idleTimeoutMs = Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs > 0
        ? options.idleTimeoutMs
        : NODE_STREAM_TIMEOUT_MS;
    // Idle timeout + post-completion grace + client-disconnect share one controller.
    const controller = new AbortController();
    let idleTimer = null;
    let graceTimer = null;
    let idleTimedOut = false;
    let graceTimedOut = false;
    const armIdleTimer = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
            idleTimedOut = true;
            controller.abort();
        }, idleTimeoutMs);
    };
    const syncGraceTimer = (sawCompletion) => {
        if (sawCompletion) {
            // Grace becomes the sole deadline once completion is seen so a large
            // SSE_COMPLETION_GRACE_MS cannot be pre-empted by idleTimer.
            clearTimeout(idleTimer);
            idleTimer = null;
            if (!graceTimer) {
                graceTimer = setTimeout(() => {
                    graceTimedOut = true;
                    logWarn(`[sse-grace] Node stream idle for ${completionGraceMs}ms after completion signal; closing`);
                    controller.abort();
                }, completionGraceMs);
            }
        } else if (graceTimer) {
            clearTimeout(graceTimer);
            graceTimer = null;
        }
    };
    const onClientAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onClientAbort, { once: true });
    if (options.signal?.aborted) controller.abort();
    try {
        if (!token) return { success: false, error: 'Auth token not found' };
        if (typeof fetch !== 'function') return { success: false, error: 'Fetch API is unavailable' };

        // Mirror the headers the browser path sends. Without the Baxia headers
        // and a Chrome UA Qwen's WAF serves a non-SSE challenge page; without a
        // single fresh X-Request-Id it answers Internal_Server_Error.
        const headers = {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`,
            'Accept': 'application/json',
            'X-Accel-Buffering': 'no',
            'User-Agent': USER_AGENT
        };
        if (options.headers && typeof options.headers === 'object') {
            Object.assign(headers, options.headers);
        }
        // A browserless fetch needs the tab's session cookies and a normal
        // Origin/Referer or Qwen's WAF answers 200 with a non-SSE challenge.
        if (options.cookie) {
            headers['Cookie'] = options.cookie;
            try {
                const origin = new URL(apiUrl).origin;
                headers['Origin'] = origin;
                headers['Referer'] = `${origin}/`;
            } catch { /* apiUrl is always absolute in practice */ }
        }
        for (const key of Object.keys(headers)) {
            if (/^x-request-id$/i.test(key)) delete headers[key];
        }
        headers['X-Request-Id'] = crypto.randomUUID
            ? crypto.randomUUID()
            : String(Date.now()) + Math.random().toString(16).slice(2);
        headers['Authorization'] = `Bearer ${token}`;

        armIdleTimer();
        const response = await fetch(apiUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            // Without this a stalled connection hangs forever (seen as a 6.5 min
            // dead request with no log line). An idle timeout is flagged below
            // and retried on a fresh chat by isNodeStreamTimeout.
            signal: controller.signal
        });

        if (!response.ok) {
            const errorBody = await response.text();
            return { success: false, status: response.status, statusText: response.statusText, errorBody };
        }

        if (payload.stream === false) {
            const jsonResponse = await response.json();
            // Shared classifier: nested success:false / data.code count as errors
            // too; only RateLimited maps to 429 (gotcha #21).
            const classified = classifyJsonErrorBody(jsonResponse, isQuotaLimitDelta);
            if (classified) {
                return { success: false, ...classified, errorBody: JSON.stringify(jsonResponse) };
            }
            return { success: true, isTask: true, data: jsonResponse };
        }

        const contentType = response.headers.get('content-type') || '';
        if (!contentType.includes('text/event-stream')) {
            const body = await response.text();
            return parseNonSseCompletionBody(body);
        }

        const reader = response.body?.getReader?.();
        if (!reader) {
            const body = await response.text();
            return parseNonSseCompletionBody(body);
        }

        const decoder = new TextDecoder();
        const thinkingState = createThinkingAccumulator();
        const allowedToolNames = options.allowedToolNames instanceof Set ? options.allowedToolNames : null;
        const nativeAcc = allowedToolNames ? createNativeToolCallAccumulator() : null;
        const phaseState = createSsePhaseState();
        let buffer = '';
        let fullContent = '';
        let responseId = null;
        let responseChatId = null;
        let usage = null;
        let streamError = null;

        const processSseLine = (rawLine) => {
            const line = rawLine.trim();
            if (!line || !line.startsWith('data:')) return;

            const jsonStr = line.substring(5).trim();
            if (!jsonStr) return;
            if (jsonStr === '[DONE]') {
                phaseState.finished = true;
                return;
            }

            try {
                const chunk = JSON.parse(jsonStr);

                // Shared pure classifier (upstreamErrors.js): RateLimited → 429,
                // other structured errors → 500 immediately (R3/R3b), quota delta
                // → 429 quotaLimited (gotcha #35). The browser evaluate path runs
                // a behavior-tested mirror of this exact logic.
                const chunkError = classifySseChunkError(chunk, isQuotaLimitDelta);
                if (chunkError) {
                    const errBody = JSON.stringify(chunk);
                    logWarn(`[upstream-error] stream status=${chunkError.status}${chunkError.quotaLimited ? ' quota-limit' : ''} code=${chunk.code || 'n/a'} model=${payload?.model || 'n/a'} chat_id=${payload?.chat_id || 'n/a'} body=${errBody.slice(0, 500)}`);
                    streamError = { ...chunkError, errorBody: errBody };
                    phaseState.finished = true;
                    return;
                }

                const rc = chunk['response.created'];
                if (rc && typeof rc === 'object') {
                    if (rc.response_id || rc.responseId) responseId = rc.response_id || rc.responseId;
                    if (rc.chat_id || rc.chatId) responseChatId = rc.chat_id || rc.chatId;
                }
                if (chunk.response_id || chunk.responseId) responseId = chunk.response_id || chunk.responseId;

                if (chunk.choices && chunk.choices[0]) {
                    const choice = chunk.choices[0];
                    const delta = choice.delta || choice.message;
                    let hasNativeDelta = false;
                    if (delta?.function_call) {
                        hasNativeDelta = true;
                        if (nativeAcc) collectNativeCall(nativeAcc, delta.function_call, allowedToolNames);
                    }
                    if (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0) {
                        hasNativeDelta = true;
                        if (nativeAcc) {
                            for (const tc of delta.tool_calls) {
                                const fn = tc?.function || tc;
                                collectNativeCall(nativeAcc, { id: tc?.id ?? tc?.index, name: fn?.name, arguments: fn?.arguments }, allowedToolNames);
                            }
                        }
                    }
                    const { reasoning, content } = consumeThinkingDelta(thinkingState, delta);
                    const emittedContent = applySseChoicePhase(phaseState, choice, { content, reasoning, hasNativeDelta });
                    if (emittedContent) {
                        fullContent += emittedContent;
                        if (typeof onChunk === 'function') {
                            onChunk(emittedContent);
                            hasStreamedChunks = true;
                        }
                    }
                    if (reasoning) {
                        fullReasoning += reasoning;
                        if (typeof onReasoning === 'function') onReasoning(reasoning);
                    }
                }

                if (chunk.usage) usage = chunk.usage;
            } catch {
                // Ignore broken chunks, keep reading stream.
            }
        };

        try {
            while (!phaseState.finished) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunkText = decoder.decode(value, { stream: true });
                // Only real SSE data moves the idle deadline, before AND after completion. A stalled generation
                // that keeps sending `: ping` must still time out and be retried instead of hanging the client.
                const madeProgress = hasSseProgress(chunkText, buffer);
                if (!phaseState.sawCompletion && madeProgress) armIdleTimer();

                buffer += chunkText;
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';

                for (const rawLine of lines) {
                    processSseLine(rawLine);
                    if (phaseState.finished) break;
                }
                if (!phaseState.finished) {
                    const sawDataFrame = lines.some(l => l.trim().startsWith('data:'));
                    if (phaseState.sawCompletion) {
                        // Reset on any `data:` frame so active multi-phase/metadata streams
                        // aren't cut by a fixed deadline, while `: ping` still expires grace.
                        if (sawDataFrame) {
                            clearTimeout(graceTimer);
                            graceTimer = null;
                        }
                        syncGraceTimer(true);
                    } else {
                        syncGraceTimer(false);
                        if (madeProgress) armIdleTimer();
                    }
                }
            }
        } catch (readErr) {
            if (!(graceTimedOut && phaseState.sawCompletion) || options.signal?.aborted) {
                throw readErr;
            }
        } finally {
            clearTimeout(graceTimer);
            graceTimer = null;
        }
        if (!phaseState.finished && buffer.trim()) {
            processSseLine(buffer);
        }

        // We may stop at [DONE] or grace timeout before EOF; release the connection.
        reader.cancel().catch(() => {});

        if (streamError) {
            return { success: false, ...streamError, hasStreamedChunks, hasStreamedReasoning: fullReasoning.length > 0 };
        }

        if (!phaseState.finished && !phaseState.sawCompletion) {
            return {
                success: false,
                error: 'Stream closed before completion',
                interrupted: true,
                hasStreamedChunks,
                hasStreamedReasoning: fullReasoning.length > 0
            };
        }

        const native = nativeAcc ? flushNativeToolCalls(nativeAcc, allowedToolNames) : { calls: [], dropped: [] };
        const resultData = {
            id: responseId || 'chatcmpl-' + Date.now(),
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: payload.model,
            choices: [{
                index: 0,
                message: {
                    role: 'assistant',
                    content: fullContent,
                    ...(fullReasoning ? { reasoning_content: fullReasoning } : {})
                },
                // An answer Qwen cut at its token limit stays "length": reporting "stop" would make a client treat a
                // truncated reply (and a half-written file or tool call) as complete.
                finish_reason: normalizeFinishReason(phaseState.finishReason)
            }],
            usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
            response_id: responseId,
            ...(responseChatId ? { chatId: responseChatId } : {})
        };
        if (native.calls.length > 0) resultData.native_tool_calls = native.calls;
        if (native.dropped.length > 0) resultData.native_tool_dropped = native.dropped;

        return {
            success: true,
            isTask: false,
            hasStreamedChunks,
            hasStreamedReasoning: fullReasoning.length > 0,
            graceTimedOut,
            data: resultData
        };
    } catch (error) {
        const text = error?.toString ? error.toString() : String(error);
        const nodeTimeout = idleTimedOut || error?.name === 'TimeoutError' || /aborted due to timeout|operation timed out/i.test(text);
        const message = idleTimedOut ? `TimeoutError: no data from Qwen for ${idleTimeoutMs}ms` : text;
        // Preserve this flag: retrying after partial SSE output would duplicate
        // already-delivered text in the client.
        // Fix (R9): propagate hasStreamedReasoning from the catch path so the
        // stream-timeout/interrupt retry (handleApiError) can suppress duplicate
        // reasoning — fullReasoning is declared in the outer function scope.
        return { success: false, error: message, nodeTimeout, hasStreamedChunks, hasStreamedReasoning: fullReasoning.length > 0 };
    } finally {
        clearTimeout(idleTimer);
        clearTimeout(graceTimer);
        options.signal?.removeEventListener('abort', onClientAbort);
    }
}

// Qwen's Aliyun WAF (Baxia) challenges requests that lack the bx-ua/bx-umidtoken
// headers generated by et_f.js in the browser. session/baxia.json stores a set
// captured from one real UI request; they live for the whole session.
const BAXIA_HEADERS_FILE = path.join(__dirname, '..', '..', 'session', 'baxia.json');

export function loadBaxiaHeaders() {
    try {
        if (!fs.existsSync(BAXIA_HEADERS_FILE)) return null;
        const raw = JSON.parse(fs.readFileSync(BAXIA_HEADERS_FILE, 'utf8'));
        const src = raw.headers || raw.extraHeaders || raw;
        const out = {};
        const seen = new Set();
        for (const [k, v] of Object.entries(src)) {
            if (/^(cookie|content-length|host|authorization|accept-encoding|connection|x-request-id)$/i.test(k)) continue;
            // Headers normalizes casing: sending both "Version" and "version"
            // produces one comma-joined value, which Qwen rejects.
            const norm = k.toLowerCase();
            if (seen.has(norm)) continue;
            seen.add(norm);
            out[k] = String(v);
        }
        return Object.keys(out).length ? out : null;
    } catch (e) {
        logWarn(`Failed to read ${BAXIA_HEADERS_FILE}: ${e.message}`);
        return null;
    }
}

// `loadBaxiaHeaders()` deliberately drops cookies (the browser supplies them
// itself). A Node fetch has no browser cookie jar, so copy the Qwen cookies
// from the worker tab before using the streaming path.
async function qwenCookieHeader(page) {
    try {
        const client = await page.createCDPSession();
        try {
            const { cookies } = await client.send('Network.getAllCookies');
            const cookie = cookies
                .filter(c => /(^|\.)qwen\.ai$/.test(c.domain))
                .map(c => `${c.name}=${c.value}`)
                .join('; ');
            return cookie || null;
        } finally {
            await client.detach();
        }
    } catch (e) {
        logWarn(`Could not read Qwen cookies for node streaming: ${e.message}`);
        return null;
    }
}

// Qwen web tokens live ~15 minutes; the page keeps refreshing them. Take the
// freshest token straight from the tab before each request.
async function syncTokenFromPage(page) {
    try {
        const fresh = await readTokenFromQwenTab(getBrowserContext())
            || await page.evaluate(() => localStorage.getItem('token'));
        if (!fresh || fresh === authToken) return;
        authToken = fresh;
        saveAuthToken(fresh);
        logInfo('Token updated from browser');
    } catch (e) {
        logWarn(`Failed to update token from browser: ${e.message}`);
    }
}

// Deletes a chat from Qwen history. Used for one-shot chats
// created for requests without conversation_id (OpenCode etc.).
export async function deleteChatV2(chatId) {
    if (!chatId) return false;

    const browserContext = getBrowserContext();
    if (!browserContext) return false;

    let page = null;
    try {
        await resolveAuthToken(browserContext);
        page = await pagePool.getPage(browserContext);
        await syncTokenFromPage(page);

        const headers = loadBaxiaHeaders() || {};
        const result = await page.evaluate(async ({ id, token, extraHeaders }) => {
            try {
                const h = {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`,
                    'X-Request-Id': crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2)
                };
                for (const [k, v] of Object.entries(extraHeaders || {})) h[k] = v;
                h['Authorization'] = `Bearer ${token}`;

                const response = await fetch(`/api/v2/chats/${id}`, {
                    method: 'DELETE',
                    credentials: 'include',
                    headers: h
                });
                return { ok: response.ok, status: response.status, body: (await response.text()).slice(0, 200) };
            } catch (e) {
                return { ok: false, error: e.toString() };
            }
        }, { id: chatId, token: authToken, extraHeaders: headers });

        if (result.ok) {
            logInfo(`[chat-cleanup] deleted chat ${chatId} status=${result.status}`);
            return true;
        }
        logWarn(`[chat-cleanup] failed chat ${chatId} status=${result.status || 'n/a'} error=${result.error || ''} body=${(result.body || '').slice(0, 120)}`);
        return false;
    } catch (e) {
        logWarn(`[chat-cleanup] exception deleting chat ${chatId}: ${e.message}`);
        return false;
    } finally {
        if (page) pagePool.releasePage(page);
    }
}

async function executeApiRequest(page, apiUrl, payload, token, onChunk = null, onReasoning = null, options = {}) {
    const baxiaHeaders = loadBaxiaHeaders();
    const allowedToolNames = options.allowedToolNames instanceof Set ? Array.from(options.allowedToolNames) : null;
    const collectOnly = options.collectOnly === true;
    const wantsStreaming = payload?.stream !== false && (typeof onChunk === 'function' || collectOnly);
    // With the captured Baxia headers + real UA + tab cookies a Node fetch passes
    // Qwen's WAF, so every streaming request uses it: the client gets real
    // incremental output and no single page.evaluate can hit protocolTimeout.
    // A WAF challenge still falls back to the browser fetch below.
    const useNodeStreaming = wantsStreaming;

    // Watch the tab from the start: a captcha can appear during the Node fetch
    // too, and the browser fallback below needs the same watcher instance.
    const captchaWatcher = startCaptchaWatcher(page, () => {
        const notify = typeof options.onCaptcha === 'function'
            ? options.onCaptcha
            : (typeof onChunk === 'function' ? onChunk : null);
        if (notify) notify(CAPTCHA_NOTICE);
    });

    if (useNodeStreaming) {
        const cookie = await qwenCookieHeader(page);
        const streamedResponse = await executeApiRequestWithNodeStreaming(
            apiUrl, payload, token,
            typeof onChunk === 'function' ? onChunk : null,
            onReasoning,
            { ...options, headers: baxiaHeaders || undefined, cookie }
        );

        // Qwen's Aliyun WAF blocks a browserless fetch lacking the real session
        // headers and returns a non-SSE challenge page. Do NOT return that -
        // fall through to browser evaluate, which carries the actual session.
        const wafBlockedNodeStream =
            streamedResponse.success !== true &&
            /Unexpected non-SSE 200/i.test(String(streamedResponse.error || ''));

        // Thinking already reached the client: do not re-POST into the same chat.
        if (!streamedResponse.success && !streamedResponse.status && streamedResponse.hasStreamedReasoning
            && !streamedResponse.hasStreamedChunks) {
            captchaWatcher.stop();
            return { ...streamedResponse, interrupted: true };
        }

        const canReturnDirectly = options.signal?.aborted || !wafBlockedNodeStream && (
            streamedResponse.success ||
            streamedResponse.interrupted === true ||
            streamedResponse.nodeTimeout === true ||
            Boolean(streamedResponse.status) ||
            Boolean(streamedResponse.errorBody) ||
            streamedResponse.hasStreamedChunks === true
        );

        if (canReturnDirectly) {
            captchaWatcher.stop();
            // Collect-only output went to an internal sink: the client has seen
            // nothing, so a broken stream is safe to retry (on a fresh chat).
            if (collectOnly && streamedResponse.success !== true && streamedResponse.hasStreamedChunks) {
                return { ...streamedResponse, hasStreamedChunks: false, interrupted: !streamedResponse.status };
            }
            return streamedResponse;
        }

        logWarn(`Node-streaming unavailable (${streamedResponse.error || 'unknown error'}), falling back to browser fetch.`);
    }

    // Lets a client Stop reach the fetch running inside the tab (forwardAbortToBrowserFetch).
    const abortId = options.signal ? `pf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}` : null;
    const requestBody = { apiUrl, payload, token, headers: baxiaHeaders || null, allowedToolNames, abortId, completionGraceMs: SSE_COMPLETION_GRACE_MS };

    logDebug(`Using token: ${token ? 'Session token' : 'No token'}`);
    logDebug(`API URL: ${apiUrl}`);

    if (options.signal?.aborted) {
        captchaWatcher.stop();
        return { success: false, error: 'Client disconnected', aborted: true };
    }
    const disposeAbortFetch = forwardAbortToBrowserFetch(page, abortId, options.signal);
    let rawPromise;
    try {
        rawPromise = page.evaluate(async (data) => {
        try {
            // Registered synchronously, before the first await: CDP runs evaluates in order, so a
            // Stop that arrives right after dispatch always finds this controller.
            const abortCtl = new AbortController();
            if (data.abortId) {
                window.__proxyAborts = window.__proxyAborts || {};
                window.__proxyAborts[data.abortId] = abortCtl;
            }
            // Mirrors src/api/reasoning.js: page.evaluate cannot import ES modules.
            const partsText = (v) => {
                if (typeof v === 'string') return v;
                if (Array.isArray(v)) return v.map(partsText).join('');
                if (v && typeof v === 'object') {
                    if (typeof v.text === 'string') return v.text;
                    if (v.content !== undefined) return partsText(v.content);
                }
                return '';
            };
            const joinParts = (v, sep) => {
                const raw = (v && typeof v === 'object' && !Array.isArray(v) && v.content !== undefined) ? v.content : v;
                const list = Array.isArray(raw) ? raw : (raw == null ? [] : [raw]);
                return list.map(p => partsText(p).trim()).filter(Boolean).join(sep);
            };
            const normalizeToolName = (name) => {
                let n = String(name || '').trim();
                const lower = n.toLowerCase();
                for (const p of ['functions.', 'default_api.']) {
                    if (lower.startsWith(p)) { n = n.slice(p.length); break; }
                }
                return n.trim();
            };
            const jsonComplete = (s) => {
                const t = String(s || '').trim();
                if (!t.startsWith('{') && !t.startsWith('[')) return false;
                try { JSON.parse(t); return true; } catch { return false; }
            };
            const parseArgsObject = (rawArgs) => {
                if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return { ok: true, value: rawArgs };
                const t = typeof rawArgs === 'string' ? rawArgs.trim() : '';
                if (!t) return { ok: true, value: {} };
                try {
                    const parsed = JSON.parse(t);
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ok: true, value: parsed };
                    return { ok: false, error: 'arguments must be a JSON object' };
                } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
            };
            const allowedToolNames = Array.isArray(data.allowedToolNames) ? new Set(data.allowedToolNames) : null;
            const nativeCalls = [];
            const collectNative = (fc) => {
                if (!fc || !allowedToolNames) return;
                const name = normalizeToolName(fc.name || (fc.function && fc.function.name) || '');
                const rawArgs = typeof fc.arguments === 'string' ? fc.arguments
                    : (fc.arguments ? JSON.stringify(fc.arguments)
                    : (typeof (fc.function && fc.function.arguments) === 'string' ? fc.function.arguments
                    : (fc.function && fc.function.arguments ? JSON.stringify(fc.function.arguments) : '')));
                const cid = String(fc.id ?? fc.call_id ?? fc.tool_call_id ?? fc.index ?? '').trim();
                let call = null;
                if (cid) {
                    call = nativeCalls.find(c => c.cid === cid && (!name || !c.name || c.name === name)) || null;
                    if (!call) { call = { cid, name, arguments: '' }; nativeCalls.push(call); }
                } else {
                    call = nativeCalls[nativeCalls.length - 1] || null;
                    const newByName = !!(name && call && call.name && call.name !== name);
                    const boundary = !!(call && rawArgs && jsonComplete(call.arguments) && String(rawArgs).trim().startsWith('{') && !String(rawArgs).startsWith(call.arguments));
                    if (!call || newByName || boundary) { call = { cid: '', name, arguments: '' }; nativeCalls.push(call); }
                }
                if (name) call.name = name;
                if (!rawArgs) return;
                const prev = call.arguments || '';
                if (!prev) call.arguments = rawArgs;
                else if (rawArgs.startsWith(prev)) call.arguments = rawArgs;
                else if (prev.startsWith(rawArgs)) { /* keep */ }
                else call.arguments += rawArgs;
            };
            const flushNative = () => {
                const out = { calls: [], dropped: [] };
                for (const entry of nativeCalls) {
                    const name = normalizeToolName(entry.name || '');
                    if (!name) continue;
                    if (allowedToolNames && !allowedToolNames.has(name)) { out.dropped.push('undeclared tool: ' + name); continue; }
                    const rawArgs = String(entry.arguments || '').trim() || '{}';
                    const parsed = parseArgsObject(rawArgs);
                    if (!parsed.ok) { out.dropped.push('unusable arguments for ' + name + ': ' + parsed.error); continue; }
                    out.calls.push({
                        id: String(entry.cid || ('call_' + Math.random().toString(16).slice(2) + Date.now().toString(16))),
                        type: 'function',
                        function: { name, arguments: JSON.stringify(parsed.value) },
                        index: out.calls.length
                    });
                }
                return out;
            };
            const thinkState = { thought: '', seenTitles: [], blockFinished: false };
            const consumeThinking = (delta) => {
                const out = { reasoning: '', content: '' };
                if (!delta || typeof delta !== 'object') return out;
                const phase = String(delta.phase || '').toLowerCase();
                const status = String(delta.status || '').toLowerCase();
                const isSummary = phase.includes('summary');
                const isThinking = !isSummary && (phase === 'thinking' || phase === 'think' || phase === 'reasoning');
                const body = delta.content ?? delta.text ?? delta.output_text;
                const directReasoning = partsText(delta.reasoning_content);
                if (directReasoning) out.reasoning += directReasoning;
                else if (isThinking) out.reasoning += partsText(body);
                if (isSummary) {
                    if (status === 'finished') { thinkState.blockFinished = true; return out; }
                    const extra = delta.extra || {};
                    const rawTitles = extra.summary_title && typeof extra.summary_title === 'object'
                        && Object.prototype.hasOwnProperty.call(extra.summary_title, 'content')
                        ? extra.summary_title.content : extra.summary_title;
                    const titleList = Array.isArray(rawTitles) ? rawTitles : (rawTitles ? [rawTitles] : []);
                    for (const item of titleList) {
                        const title = partsText(item).trim();
                        if (title && !thinkState.seenTitles.includes(title)) {
                            thinkState.seenTitles.push(title);
                            out.reasoning += `**${title}**\n\n`;
                        }
                    }
                    const thoughtText = joinParts(extra.summary_thought, '\n\n');
                    if (thoughtText && thoughtText !== thinkState.thought) {
                        let added = '';
                        if (thinkState.thought && thoughtText.startsWith(thinkState.thought)) {
                            added = thoughtText.slice(thinkState.thought.length);
                            thinkState.thought = thoughtText;
                        } else if (thinkState.blockFinished && !thoughtText.startsWith(thinkState.thought)) {
                            added = '\n\n' + thoughtText;
                            thinkState.thought = (thinkState.thought ? thinkState.thought + '\n\n' : '') + thoughtText;
                        } else if (!thinkState.thought) {
                            added = thoughtText;
                            thinkState.thought = thoughtText;
                        } else {
                            let p = 0;
                            while (p < thinkState.thought.length && p < thoughtText.length && thinkState.thought[p] === thoughtText[p]) p++;
                            added = thoughtText.slice(p);
                            thinkState.thought = thoughtText;
                        }
                        thinkState.blockFinished = false;
                        if (added) out.reasoning += added;
                    }
                    return out;
                }
                if (isThinking) return out;
                out.content += partsText(body);
                return out;
            };

            // --- BEGIN upstream-classifiers mirror ---
            // Mirror of src/api/upstreamErrors.js + quotaLimit.js for the page
            // context (no ES module imports inside evaluate). Never reference
            // Node-scope symbols here (gotcha #36). verify-audit-fixes.mjs
            // extracts this block and compares behavior with the Node modules
            // on identical vectors — keep the logic in sync.
            const isQuotaDelta = (delta) => {
                if (!delta) return false;
                if (delta.extra && 'update_member' in delta.extra) return delta.extra.update_member === true;
                const content = delta.content || '';
                if (typeof content !== 'string') return false;
                if (delta.status !== 'finished') return false;
                if (content.length > 300) return false;
                const patterns = [/you'?ve reached today'?s .+ limit/i, /upgrade your membership/i, /switch to another model/i];
                let hits = 0;
                for (const pattern of patterns) if (pattern.test(content)) hits++;
                return hits >= 2;
            };
            const classifyChunkError = (chunk) => {
                if (!chunk || typeof chunk !== 'object') return null;
                if (chunk.code === 'RateLimited') return { status: 429 };
                if (chunk.code && !chunk.choices) return { status: 500 };
                if (chunk.error && !chunk.choices) return { status: 500 };
                const choice = chunk.choices && chunk.choices[0];
                const delta = choice && (choice.delta || choice.message);
                if (isQuotaDelta(delta)) return { status: 429, quotaLimited: true };
                return null;
            };
            const classifyJsonError = (parsed) => {
                if (!parsed || typeof parsed !== 'object') return null;
                const topLevelCode = parsed.code;
                const nestedCode = parsed.data && parsed.data.code;
                const hasStructuredError =
                    parsed.success === false ||
                    Boolean(parsed.error) ||
                    Boolean(parsed.data && parsed.data.error) ||
                    Boolean(topLevelCode) ||
                    Boolean(nestedCode);
                if (hasStructuredError) {
                    const isRateLimited = topLevelCode === 'RateLimited' || nestedCode === 'RateLimited';
                    return { status: isRateLimited ? 429 : 500 };
                }
                const choice = parsed.choices && parsed.choices[0];
                const delta = choice && (choice.delta || choice.message);
                if (isQuotaDelta(delta)) return { status: 429, quotaLimited: true };
                return null;
            };
            // --- END upstream-classifiers mirror ---

            // --- BEGIN sse-phase-state mirror ---
            // Mirror of src/api/reasoning.js (createSsePhaseState / applySseChoicePhase).
            // Never reference Node-scope symbols here (gotcha #36 / #62).
            const createPhaseState = () => ({
                finished: false,
                sawCompletion: false,
                needPhaseSeparator: false,
                hasContent: false,
                endsWithNewline: false,
                finishReason: null
            });
            const applyChoicePhase = (state, choice, opts = {}) => {
                const delta = choice?.delta || choice?.message;
                let emittedContent = opts.content || '';
                if (emittedContent) {
                    state.sawCompletion = false;
                    if (state.needPhaseSeparator) {
                        if (state.hasContent && !state.endsWithNewline && !emittedContent.startsWith('\n')) {
                            emittedContent = '\n\n' + emittedContent;
                        }
                        state.needPhaseSeparator = false;
                    }
                    state.hasContent = true;
                    state.endsWithNewline = emittedContent.endsWith('\n');
                }
                if (opts.reasoning) {
                    state.sawCompletion = false;
                    if (state.hasContent) state.needPhaseSeparator = true;
                }
                if (opts.hasNativeDelta) {
                    state.sawCompletion = false;
                    if (state.hasContent) state.needPhaseSeparator = true;
                }
                const isAnswerPhase = !delta?.phase || delta.phase === 'answer';
                if (delta && delta.status === 'finished' && isAnswerPhase) {
                    state.sawCompletion = true;
                    if (state.hasContent) state.needPhaseSeparator = true;
                } else if (delta && ((delta.status && delta.status !== 'finished') || (delta.phase && !isAnswerPhase))) {
                    state.sawCompletion = false;
                }
                if (choice?.finish_reason) {
                    state.sawCompletion = true;
                    state.finishReason = choice.finish_reason;
                    if (state.hasContent) state.needPhaseSeparator = true;
                }
                return emittedContent;
            };
            // --- END sse-phase-state mirror ---

            const t = data.token;
            if (!t) return { success: false, error: 'Auth token not found' };

            const headers = {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${t}`,
                'Accept': 'application/json',
                'X-Accel-Buffering': 'no'
            };
            if (data.headers) {
                for (const [k, v] of Object.entries(data.headers)) headers[k] = v;
                headers['Authorization'] = `Bearer ${t}`;
            }
            // The UI always sends exactly one request id. baxia headers no longer
            // carry one (loadBaxiaHeaders strips it), so add a fresh single id
            // here. Sending two made Qwen reject with Internal_Server_Error.
            headers['X-Request-Id'] = crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2);

            const response = await fetch(data.apiUrl, {
                method: 'POST',
                headers,
                body: JSON.stringify(data.payload),
                signal: abortCtl.signal
            });

            if (response.ok) {
                if (data.payload.stream === false) {
                    const jsonResponse = await response.json();
                    const classified = classifyJsonError(jsonResponse);
                    if (classified) {
                        return { success: false, ...classified, errorBody: JSON.stringify(jsonResponse) };
                    }
                    return { success: true, isTask: true, data: jsonResponse };
                }

                const contentType = response.headers.get('content-type') || '';

                if (!contentType.includes('text/event-stream')) {
                    const body = await response.text();
                    try {
                        const parsed = JSON.parse(body);
                        // API sometimes returns JSON with success=false and code at HTTP 200.
                        const classified = classifyJsonError(parsed);
                        if (classified) {
                            return { success: false, ...classified, errorBody: body };
                        }
                        // Valid JSON completion response (sometimes Qwen returns this way)
                        if (parsed.choices || parsed.id || (parsed.success === true && parsed.data)) {
                            return { success: true, isTask: false, data: parsed };
                        }
                    } catch { /* not JSON, treat as unexpected */ }
                    return { success: false, error: 'Unexpected non-SSE 200 response', errorBody: body };
                }

                const reader = response.body.getReader();
                const decoder = new TextDecoder();
                const phaseState = createPhaseState();
                const completionGraceMs = Number.isFinite(data.completionGraceMs) && data.completionGraceMs > 0 ? data.completionGraceMs : 10_000;
                let buffer = '';
                let fullContent = '';
                let fullReasoning = '';
                let responseId = null;
                let responseChatId = null;
                let usage = null;
                let streamError = null;
                let graceTimer = null;
                let graceTimedOut = false;
                const syncGraceTimer = (sawCompletion) => {
                    if (sawCompletion) {
                        if (!graceTimer) {
                            graceTimer = setTimeout(() => {
                                graceTimedOut = true;
                                abortCtl.abort();
                            }, completionGraceMs);
                        }
                    } else if (graceTimer) {
                        clearTimeout(graceTimer);
                        graceTimer = null;
                    }
                };

                const processBrowserSseLine = (rawLine) => {
                    const trimmedLine = rawLine.trim();
                    if (!trimmedLine || !trimmedLine.startsWith('data:')) return;
                    const jsonStr = trimmedLine.substring(5).trim();
                    if (!jsonStr) return;
                    if (jsonStr === '[DONE]') {
                        phaseState.finished = true;
                        return;
                    }
                    try {
                        const chunk = JSON.parse(jsonStr);

                        // Behavior-tested mirror of classifySseChunkError. Never
                        // reference Node-scope symbols here (gotcha #36): the old
                        // logWarn/payload copy-paste threw ReferenceError inside
                        // the page and the catch below swallowed structured errors.
                        const chunkError = classifyChunkError(chunk);
                        if (chunkError) {
                            streamError = { ...chunkError, errorBody: JSON.stringify(chunk) };
                            phaseState.finished = true;
                            return;
                        }

                        const rc = chunk['response.created'];
                        if (rc && typeof rc === 'object') {
                            if (rc.response_id || rc.responseId) responseId = rc.response_id || rc.responseId;
                            if (rc.chat_id || rc.chatId) responseChatId = rc.chat_id || rc.chatId;
                        }
                        if (chunk.response_id || chunk.responseId) responseId = chunk.response_id || chunk.responseId;
                        if (chunk.choices && chunk.choices[0]) {
                            const choice = chunk.choices[0];
                            const delta = choice.delta || choice.message;
                            let hasNativeDelta = false;
                            if (delta && delta.function_call) {
                                hasNativeDelta = true;
                                collectNative(delta.function_call);
                            }
                            if (delta && Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
                                hasNativeDelta = true;
                                for (const tc of delta.tool_calls) {
                                    const fn = tc.function || tc;
                                    collectNative({ id: tc.id ?? tc.index, name: fn.name, arguments: fn.arguments });
                                }
                            }
                            const { reasoning, content } = consumeThinking(delta);
                            const emittedContent = applyChoicePhase(phaseState, choice, { content, reasoning, hasNativeDelta });
                            if (reasoning) fullReasoning += reasoning;
                            if (emittedContent) fullContent += emittedContent;
                        }
                        if (chunk.usage) usage = chunk.usage;
                    } catch { /* ignore parse errors for individual chunks */ }
                };

                try {
                    while (!phaseState.finished) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        buffer += decoder.decode(value, { stream: true });
                        const lines = buffer.split('\n');
                        buffer = lines.pop() || '';

                        for (const line of lines) {
                            processBrowserSseLine(line);
                            if (phaseState.finished) break;
                        }
                        if (!phaseState.finished) {
                            const sawDataFrame = lines.some(l => l.trim().startsWith('data:'));
                            if (phaseState.sawCompletion) {
                                if (sawDataFrame) {
                                    clearTimeout(graceTimer);
                                    graceTimer = null;
                                }
                                syncGraceTimer(true);
                            } else {
                                syncGraceTimer(false);
                            }
                        }
                    }
                } catch (readErr) {
                    if (!(graceTimedOut && phaseState.sawCompletion) || abortCtl.__proxyClientAborted) throw readErr;
                } finally {
                    clearTimeout(graceTimer);
                    graceTimer = null;
                }
                if (!phaseState.finished && buffer.trim()) {
                    processBrowserSseLine(buffer);
                }
                reader.cancel().catch(() => {});

                if (streamError) {
                    return { success: false, ...streamError };
                }

                if (!phaseState.finished && !phaseState.sawCompletion) {
                    return { success: false, error: 'Stream closed before completion', interrupted: true, hasStreamedReasoning: fullReasoning.length > 0 };
                }

                const native = flushNative();
                const resultData = {
                    id: responseId || 'chatcmpl-' + Date.now(),
                    object: 'chat.completion',
                    created: Math.floor(Date.now() / 1000),
                    model: data.payload.model,
                    choices: [{
                        index: 0,
                        message: {
                            role: 'assistant',
                            content: fullContent,
                            ...(fullReasoning ? { reasoning_content: fullReasoning } : {})
                        },
                        // Mirror of normalizeFinishReason (resilience.js): only a token-limit cut stays "length".
                        finish_reason: (phaseState.finishReason === 'length' || phaseState.finishReason === 'max_tokens') ? 'length' : 'stop'
                    }],
                    usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
                    response_id: responseId,
                    ...(responseChatId ? { chatId: responseChatId } : {})
                };
                if (native.calls.length > 0) resultData.native_tool_calls = native.calls;
                if (native.dropped.length > 0) resultData.native_tool_dropped = native.dropped;
                return {
                    success: true,
                    isTask: false,
                    hasStreamedReasoning: fullReasoning.length > 0,
                    graceTimedOut,
                    data: resultData
                };
            }

            const errorBody = await response.text();
            return { success: false, status: response.status, statusText: response.statusText, errorBody };
        } catch (error) {
            return { success: false, error: error.toString() };
        } finally {
            if (data.abortId && window.__proxyAborts) delete window.__proxyAborts[data.abortId];
        }
        }, requestBody);
    } catch (e) {
        captchaWatcher.stop();
        disposeAbortFetch();
        return { success: false, error: String(e) };
    }
    // Keep forwarding Stop until the in-page fetch has really settled (also after a captcha
    // abandoned it): only then detach the listener.
    rawPromise.then(() => {}, () => {}).then(disposeAbortFetch);

    const clientAbort = abortSignalPromise(options.signal);
    let outcome;
    try {
        outcome = await Promise.race([
            rawPromise.then(value => ({ type: 'response', value })),
            captchaWatcher.promise.then(signal => ({ type: 'captcha', signal })),
            clientAbort.promise.then(() => ({ type: 'aborted' }))
        ]);
    } finally {
        captchaWatcher.stop();
        clientAbort.dispose();
    }

    if (outcome.type === 'aborted') {
        // Stop: the abort was forwarded into the tab. Give the evaluate a moment to unwind
        // before the tab goes back to the pool, and report it as a plain client abort.
        await Promise.race([rawPromise.catch(() => {}), delay(5_000)]);
        return { success: false, error: 'Client disconnected', aborted: true };
    }

    if (outcome.type === 'captcha') {
        // Let the abandoned evaluate settle before the page goes back to the pool.
        await Promise.race([rawPromise.catch(() => {}), delay(10_000)]);
        const cleared = await waitForCaptchaClear(page, captchaWaitMs(options), options.signal);
        return {
            success: false,
            captcha: true,
            retryable: cleared,
            error: CAPTCHA_NOTICE
        };
    }
    // Observability for the browser path: logging inside evaluate is impossible
    // (no Node logger in page context), so log structured failures here instead.
    const browserResult = outcome.value;
    if (browserResult?.graceTimedOut) {
        logWarn(`[sse-grace] Browser stream idle for ${SSE_COMPLETION_GRACE_MS}ms after completion signal; closing`);
    }
    if (browserResult && !browserResult.success && (Number(browserResult.status) >= 400 || browserResult.errorBody)) {
        logWarn(`[upstream-error] browser path status=${browserResult.status || 'n/a'}${browserResult.quotaLimited ? ' quota-limit' : ''} model=${payload?.model || 'n/a'} chat_id=${payload?.chat_id || 'n/a'} body=${String(browserResult.errorBody || browserResult.error || '').slice(0, 500)}`);
    }
    return browserResult;
}

// A fresh chat has no Qwen-side memory. The route supplies a self-contained
// transcript and, when the old chat already held earlier files, a rebuilder that
// re-attaches them. Legacy callers fall back to the single message.
export async function resolveFreshChatInput(options, message, files) {
    if (typeof options.prepareFreshChat !== 'function') {
        const freshHistoryMessage = options.freshHistoryMessage !== undefined
            ? options.freshHistoryMessage
            : options.historyMessage;
        const freshHistoryFiles = options.freshHistoryFiles !== undefined
            ? options.freshHistoryFiles
            : options.historyFiles;
        return {
            message: options.freshChatMessage || message,
            ...(options.freshSystemMessage !== undefined ? { systemMessage: options.freshSystemMessage } : {}),
            ...(freshHistoryMessage !== undefined ? { historyMessage: freshHistoryMessage } : {}),
            ...(freshHistoryFiles !== undefined ? { historyFiles: freshHistoryFiles } : {}),
            files,
            options
        };
    }
    let rebuilt;
    try {
        rebuilt = await options.prepareFreshChat();
    } catch (error) {
        return { error: error.message };
    }
    if (rebuilt.error) return { error: rebuilt.error };
    return {
        message: rebuilt.message,
        ...(rebuilt.systemMessage !== undefined ? { systemMessage: rebuilt.systemMessage } : {}),
        ...(rebuilt.historyMessage !== undefined ? { historyMessage: rebuilt.historyMessage } : {}),
        ...(rebuilt.historyFiles !== undefined ? { historyFiles: rebuilt.historyFiles } : {}),
        files: rebuilt.files,
        // Later retries reuse this input instead of uploading everything again.
        options: {
            ...options,
            prepareFreshChat: null,
            freshChatMessage: rebuilt.message,
            ...(rebuilt.systemMessage !== undefined ? { freshSystemMessage: rebuilt.systemMessage } : {}),
            ...(rebuilt.historyMessage !== undefined ? { freshHistoryMessage: rebuilt.historyMessage } : {}),
            ...(rebuilt.historyFiles !== undefined ? { freshHistoryFiles: rebuilt.historyFiles } : {}),
            tokenObj: rebuilt.tokenObj || options.tokenObj
        }
    };
}

async function handleApiError(response, tokenObj, message, model, chatId, parentId, files, retryCount, chatType, size, waitForCompletion, onChunk = null, options = {}, tools = null, toolChoice = null, systemMessage = null) {
    // Nobody is listening any more: do not log an error or burn quota on retries
    // for a normal client abort/cancel.
    if (options.signal?.aborted) {
        logDebug('Client disconnected; skipping error handling/retry');
        return { error: 'Client disconnected', aborted: true, chatId };
    }

    logRaw(JSON.stringify(response));
    const errorDetail = response.error || response.statusText
        || (typeof response.errorBody === 'string' ? response.errorBody.slice(0, 300) : 'unknown error');
    if (response.captcha || isCaptchaResponse(response)) logWarn(`Captcha flow: ${errorDetail}`);
    else logError(`Error getting response: ${errorDetail}`);
    if (response.errorBody) logDebug(`Error response body: ${response.errorBody}`);

    // Captcha: the watcher already notified the user and waited for the slider
    // to be solved. The original browser fetch died when the WAF challenged it,
    // but Qwen's server-side generation may still be running in this chat.
    // Retrying the SAME chat then gets 500 CHAT_IN_PROGRESS, so start a fresh
    // chat (full history is resent in `messages`). A captcha seen only in the
    // response body can't be waited on, so return an actionable message.
    const retryOpts = applyRetryReasoningSuppression(options, response);
    const retryOnFreshChat = async () => {
        // Part of the answer already reached the client: a retry would stream a second, different
        // answer straight after it (glued/duplicated text). Fail instead; the client keeps the
        // partial text and the error chunk tells it the answer was cut short.
        if (retryWouldDuplicateOutput(response)) {
            logWarn('[retry] skipped: content was already streamed to the client; a retry would duplicate the answer');
            return { error: 'Qwen interrupted the response after part of it was delivered. Not retrying, to avoid a duplicated answer.', chatId };
        }
        // `chatCreatedHere` alone says whether this chat is the proxy's (a client-supplied chat, or the
        // chat of a continued session, enters sendMessage() with a chatId and is never flagged). `keepChat`
        // must NOT veto the delete: it is true for nearly every request and would orphan the chat that
        // this retry is about to abandon. The abandoned chat is a FAILED one: it goes through the same cleanup policy as
        // every other delete (AUTO_DELETE_CHATS=off keeps it, =failed / =all remove it).
        if (chatId && options.chatCreatedHere
            && shouldDeleteChat({ autoDeleteAll: AUTO_DELETE_CHATS, deleteFailed: DELETE_FAILED_CHATS, failed: true })) {
            deleteChatV2(chatId).catch(() => {});
        }
        await delay(RETRY_DELAY);
        const input = await resolveFreshChatInput(retryOpts, message, files);
        if (options.signal?.aborted) return { error: 'Client disconnected', aborted: true, chatId };
        if (input.error) return { error: `Retry on a new chat failed: ${input.error}`, status: 502, chatId };
        const nextSystemMessage = input.systemMessage !== undefined ? input.systemMessage : systemMessage;
        const nextOptions = {
            ...input.options,
            ...(input.historyMessage !== undefined ? { historyMessage: input.historyMessage } : {}),
            ...(input.historyFiles !== undefined ? { historyFiles: input.historyFiles } : {})
        };
        return sendMessage(input.message, model, null, null, input.files, tools, toolChoice, nextSystemMessage, chatType, size, waitForCompletion, retryCount + 1, onChunk, nextOptions);
    };
    // Silent WAF rejection: the body carries FAIL_SYS_*/RGV587/
    // _____tmd_____/punish but no captcha is visible in the tab. Never pop up,
    // never claim verification (gotcha #52) - retry bounded on a fresh chat
    // and return a plain error once the budget is spent.
    if (isWafRejectionResponse(response)) {
        if (retryWouldDuplicateOutput(response)) {
            logError(`[waf-rejection] arrived after content was already streamed - not retrying (would duplicate the answer) ${wafRejectionExcerpt(response)}`);
            return { error: 'Qwen rejected the request at the WAF layer after part of the answer was already delivered. Not retrying, to avoid a duplicated answer.', chatId };
        }
        if (shouldRetryWafRejection(response, retryCount, MAX_RETRY_COUNT)) {
            logWarn(`[waf-rejection] ${wafRejectionExcerpt(response)} - retrying on a fresh chat (${retryCount + 1}/${MAX_RETRY_COUNT})`);
            return retryOnFreshChat();
        }
        logError(`[waf-rejection] retries exhausted (${retryCount}/${MAX_RETRY_COUNT}) ${wafRejectionExcerpt(response)}`);
        return { error: 'Qwen rejected the request at the WAF layer (no captcha was shown). Please retry shortly.', chatId };
    }

    if (response.captcha || isCaptchaResponse(response)) {
        if (response.captcha && response.retryable && retryCount < MAX_RETRY_COUNT) {
            logInfo('Captcha solved; retrying request on a fresh chat');
            return retryOnFreshChat();
        }
        if (!response.captcha) notifyCaptcha('response-body', 'handle-api-error');
        return { error: CAPTCHA_NOTICE, verification: true, captcha: true, chatId };
    }

    // Stale chat / parent_id (e.g. deleted chat on Qwen UI or expired parent):
    // automatically start a fresh chat and replay full history when available.
    if ((parentId || typeof options.prepareFreshChat === 'function') && isStaleChatOrParentError(response) && !retryWouldDuplicateOutput(response)) {
        // A bare 404 (no chat/parent wording) may be a wrong endpoint or a WAF page: one fresh chat is
        // enough to find out, more would only create junk chats.
        const staleBudget = isWeakStaleChatSignal(response) ? Math.min(1, MAX_RETRY_COUNT) : MAX_RETRY_COUNT;
        if (retryCount < staleBudget) {
            logWarn(`[session] stale chat/parent error (${errorDetail}); retrying on a fresh chat (${retryCount + 1}/${staleBudget})`);
            return retryOnFreshChat();
        }
    }

    // Qwen still generating the previous answer (commonly the request that the
    // captcha interrupted). Never replay into that chat - switch to a new one.
    if (isChatInProgress(response)) {
        if (retryCount < MAX_RETRY_COUNT) {
            logWarn(`Qwen chat still in progress; retrying on a fresh chat (${retryCount + 1}/${MAX_RETRY_COUNT})`);
            return retryOnFreshChat();
        }
        return { error: 'Qwen is still generating the previous answer. Please retry shortly.', chatId };
    }

    // The stream ended cleanly but empty. Nothing reached the client, so one retry on a fresh chat is safe; after that
    // the client gets a real error instead of a blank assistant turn.
    if (response.emptyResponse) {
        if (!retryWouldDuplicateOutput(response) && retryCount < Math.min(1, MAX_RETRY_COUNT)) {
            logWarn('Empty response; retrying once on a fresh chat');
            return retryOnFreshChat();
        }
        return { error: 'Qwen returned an empty response. Please retry.', status: 502, emptyResponse: true, chatId };
    }

    // Puppeteer cancelled a CDP call after protocolTimeout, or the Node fetch
    // stalled past NODE_STREAM_TIMEOUT_MS. Qwen may still be generating
    // server-side, so retry on a NEW chat like CHAT_IN_PROGRESS instead of
    // replaying into the abandoned one. Never surface the raw
    // `Error: ProtocolError...` / `TimeoutError...` string to the client.
    if ((response.protocolTimeout || response.interrupted || isProtocolTimeoutError(response) || isNodeStreamTimeout(response)) && response.hasStreamedChunks !== true) {
        if (retryCount < MAX_RETRY_COUNT) {
            logWarn(`Stream timeout/interruption; retrying on a fresh chat (${retryCount + 1}/${MAX_RETRY_COUNT})`);
            return retryOnFreshChat();
        }
        return { error: 'Qwen did not respond in time. Please retry shortly.', chatId, timeout: true };
    }

    // Transient browser/network failures (WAF reset, socket hang up, tab
    // navigation) previously went straight to the client. Retry the same chat
    // a bounded number of times; never replay an already-streamed answer.
    if (shouldRetryNetworkError(response, retryCount, MAX_RETRY_COUNT)) {
        logWarn(`Transient network error; retrying same chat (${retryCount + 1}/${MAX_RETRY_COUNT}) in ${RETRY_DELAY}ms`);
        await delay(RETRY_DELAY);
        return sendMessage(message, model, chatId, parentId, files, tools, toolChoice, systemMessage, chatType, size, waitForCompletion, retryCount + 1, onChunk, retryOpts);
    }

    if (response.status === 401 || (response.errorBody && (response.errorBody.includes('Unauthorized') || response.errorBody.includes('Token has expired')))) {
        logWarn('Browser token rejected (401); attempting refresh.');
        if (response.errorBody) logWarn(`401 response body: ${String(response.errorBody).slice(0, 300)}`);
        // Capture the token actually sent (may differ from tokenObj.token after
        // a createChatV2 refresh) before clearing authToken, so recovery excludes it.
        const failedToken = authToken || tokenObj?.token || null;
        authToken = null;

        // A browser token can be rejected simply because Qwen rotated it a
        // second before our request. Wait for the natural rotation, or force a
        // reload of the proxy-owned tab, then retry the SAME chat.
        if (retryCount < MAX_RETRY_COUNT) {
            const fresh = await recoverBrowserToken(getBrowserContext(), failedToken);
            if (fresh) {
                authToken = fresh;
                saveAuthToken(fresh);
                logInfo('Retrying with freshly rotated browser token');
                const refreshedTokenObj = { id: 'browser', token: fresh, source: 'browser' };
                return sendMessage(message, model, chatId, parentId, files, tools, toolChoice, systemMessage, chatType, size, waitForCompletion, retryCount + 1, onChunk, { ...retryOpts, tokenObj: refreshedTokenObj });
            }
        }
        logError('No fresh token available; re-authentication required.');
        return { error: 'Qwen session expired (401). Please log in again in the Chrome window.', status: 401, chatId };
    }

    // Quota / rate limit is terminal in single-account mode: no rotation, no
    // retry. Surface a clean 429 so the client stops and keeps history clean.
    if (response.quotaLimited || response.status === 429) {
        if (response.quotaLimited) {
            return { error: quotaLimitMessage(model), status: 429, quotaLimited: true, chatId };
        }
        return { error: rateLimitMessage(response.errorBody), status: 429, chatId };
    }

    let errorMessage = response.error || response.statusText;
    if (!errorMessage && response.errorBody) {
        try {
            const parsed = JSON.parse(response.errorBody);
            errorMessage = parsed?.data?.code || parsed?.code || parsed?.message || 'Qwen API error';
        } catch {
            errorMessage = String(response.errorBody).slice(0, 200);
        }
    }
    return { error: errorMessage || 'Request failed', details: response.errorBody || 'No additional details', chatId };
}

// --- Main public API -------------------------------------------------------

// Normalize native + text tool calls for EVERY response, including the nudge
// retry. The old code only did it for the first answer, so a valid text tool
// call in the retried answer leaked into `content` as plain text (see the
// `todowrite` fence left as text in opencode session ses_df45b870...).
function finalizeToolCallsInResponse(response, allowedToolNames, requiredToolParams, toolChoice = null) {
    if (!response?.success || response.isTask || !allowedToolNames || !response.data) {
        return { merged: [], dropped: [], textDropped: [], cleanText: '' };
    }
    const content = response.data.choices?.[0]?.message?.content || '';
    const finalized = finalizeParsedToolCalls({
        content,
        nativeCalls: response.data.native_tool_calls,
        nativeDropped: response.data.native_tool_dropped,
        allowedToolNames,
        requiredToolParams,
        toolChoice
    });
    // Keep array (even []) so resolveToolCalls() reuses this pass instead of re-parsing content.
    response.data.tool_calls_normalized = finalized.merged;
    response.data.tool_calls_dropped = finalized.dropped;
    // Prose around the call must survive even when normalized calls are present.
    response.data.tool_calls_clean_text = finalized.cleanText;
    return finalized;
}

export async function sendMessage(message, model = DEFAULT_MODEL, chatId = null, parentId = null, files = null, tools = null, toolChoice = null, systemMessage = null, chatType = 't2t', size = null, waitForCompletion = true, retryCount = 0, onChunk = null, options = {}) {
    if (!availableModels) availableModels = getAvailableModelsFromFile();

    // Ownership is decided at entry, BEFORE createChatV2: only chats the proxy
    // created may be deleted on error. A client-supplied chat_id belongs to the
    // user and must survive retries (finding #2).
    options = { ...options, chatCreatedHere: resolveChatOwnership(chatId, options.chatCreatedHere) };

    await ensureBrowserConnection();
    const browserContext = getBrowserContext();
    if (!browserContext) return { error: 'Browser is not initialized', chatId };
    if (options.signal?.aborted) return { error: 'Client disconnected', aborted: true, chatId };

    // Resolve the token ONCE: the same token must create the chat and send the
    // message, otherwise Qwen returns "chat is not exist".
    const tokenObj = options.tokenObj || await resolveAuthToken(browserContext);
    if (!tokenObj) {
        return { error: 'Auth error: failed to get token. Make sure the Qwen tab is logged in.', chatId };
    }
    if (tokenObj.token) authToken = tokenObj.token;

    const reasoningEffort = options.reasoningEffort ?? null;
    const reasoningMode = options.reasoningMode ?? modeForReasoningEffort(reasoningEffort);
    if (reasoningMode) {
        logInfo(`Reasoning mode: ${reasoningMode} (reasoning_effort: ${reasoningEffort || 'n/a'})`);
    } else if (reasoningEffort) {
        logWarn(`Unknown reasoning_effort "${reasoningEffort}"; keeping current feature_config`);
    }

    let chatAuthRetried = false;
    if (!chatId) {
        const newChatResult = await createChatV2(model, 'New chat', 0, chatType, tokenObj, false, false, {
            signal: options.signal,
            // out-of-band notice only: onChunk writes into delta.content and would glue the notice to the answer
            captchaNotify: typeof options.onCaptcha === 'function' ? options.onCaptcha : null,
            captchaWaitMs: captchaWaitMs(options)
        });
        if (newChatResult.error) {
            if (newChatResult.aborted) return { error: 'Client disconnected', aborted: true, chatId };
            return {
                error: newChatResult.captcha ? newChatResult.error : 'Failed to create chat: ' + newChatResult.error,
                status: newChatResult.status,
                unauthorized: newChatResult.unauthorized,
                quotaLimited: newChatResult.quotaLimited,
                ...(newChatResult.captcha ? { captcha: true } : {}),
                ...(newChatResult.verification ? { verification: true } : {})
            };
        }
        chatId = newChatResult.chatId;
        chatAuthRetried = Boolean(newChatResult.authRetried);
        logInfo(`Created new chat v2 with ID: ${chatId}`);
    }

    const validated = validateAndPrepareMessage(message);
    if (validated.error) {
        logError(validated.error);
        return { error: validated.error, chatId };
    }
    const messageContent = validated.content;

    if (!model || model.trim() === '') model = DEFAULT_MODEL;
    // Chat and media (t2i/t2v) alike may only use models from the synced list.
    const resolvedModel = resolveRequestedModel(model, DEFAULT_MODEL, getAvailableModelsFromFile());
    if (!resolvedModel.model) {
        logWarn(`[model-resolve] unsupported ${JSON.stringify({ requested: model, reason: resolvedModel.reason })}`);
        return {
            error: `Model "${model}" is not supported by this proxy.`,
            status: 400,
            unsupportedModel: true,
            chatId
        };
    }
    model = resolvedModel.model;
    logInfo(`Using model: "${model}"`);
    if (chatType !== 't2t') {
        const typeLabels = { t2i: 'image', t2v: 'video' };
        logInfo(`Generation type: ${chatType} (${typeLabels[chatType] || chatType})${size ? `, size: ${size}` : ''}`);
    }

    let page = null;
    try {
        page = await pagePool.getPage(browserContext);
        if (!chatAuthRetried) await syncTokenFromPage(page);

        // Detect a captcha BEFORE firing the request. The old checkVerification()
        // blocked on stdin (which hangs under NON_INTERACTIVE) and only looked at
        // the page title, so slider/WAF captchas were missed entirely. Confirm the
        // signal on a second poll so a transient frame cannot stall this request.
        const preflightSignal = await readStableCaptchaSignal(page);
        if (preflightSignal) {
            notifyCaptcha(preflightSignal, 'preflight');
            const notify = typeof options.onCaptcha === 'function' ? options.onCaptcha : onChunk;
            if (typeof notify === 'function') notify(CAPTCHA_NOTICE);
            const cleared = await waitForCaptchaClear(page, captchaWaitMs(options), options.signal);
            if (!cleared) {
                if (options.signal?.aborted) return { error: 'Client disconnected', aborted: true, chatId };
                return { error: CAPTCHA_NOTICE, verification: true, captcha: true, chatId };
            }
            // A borrowed tab is the user's own Qwen tab (often an open chat): reloading it
            // would drop what they were typing. Only reload tabs the proxy owns.
            if (!pagePool.borrowed.has(page)) {
                await page.reload({ waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT });
            }
        } else if (process.stdin.isTTY && await checkVerification(page)) {
            // Interactive mode only: a human may be mid-login on this tab.
            await page.reload({ waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT });
        }

        if (!authToken) {
            logWarn('Token missing before sending request');
            authToken = await page.evaluate(() => localStorage.getItem('token'));
            if (!authToken) return { error: 'Auth token not found. Restart in visible mode required.', chatId };
            saveAuthToken(authToken);
        }

        // Creating the chat or waiting on a captcha takes time: the client may
        // have pressed stop meanwhile.
        if (options.signal?.aborted) return { error: 'Client disconnected', aborted: true, chatId };

        logInfo('Sending request to API v2...');

        const validationTools = toolChoice === 'none'
            ? null
            : (Array.isArray(options.declaredTools) && options.declaredTools.length > 0
                ? options.declaredTools
                : (Array.isArray(tools) && tools.length > 0 ? tools : null));
        const allowedToolNames = validationTools ? toolNames(validationTools) : null;
        const requiredToolParams = allowedToolNames ? toolRequiredParams(validationTools) : null;
        const hasDeclaredTools = Boolean(allowedToolNames && allowedToolNames.size > 0);

        const rawHistoryMessage = (typeof options.historyMessage === 'string' && options.historyMessage.trim())
            ? options.historyMessage
            : null;
        const rawHistoryFiles = Array.isArray(options.historyFiles) ? options.historyFiles : [];
        if (rawHistoryMessage && parentId) {
            logWarn(`[history-split] Ignoring historyMessage because parentId=${parentId} is set; merging historyFiles only`);
        }
        const useTwoMessages = Boolean(rawHistoryMessage && !parentId);
        // Build the history node once per sendMessage() so an eventual tool-nudge
        // retry reuses the exact same `fid` instead of allocating a second history root.
        const historyNode = useTwoMessages
            ? buildUserMessageNode(
                rawHistoryMessage,
                model,
                parentId,
                rawHistoryFiles,
                chatType,
                buildChatFeatureConfig(chatType, tools, hasDeclaredTools, reasoningMode)
            )
            : null;
        const effectiveFiles = useTwoMessages
            ? (files || [])
            : [...rawHistoryFiles, ...(files || [])];

        const payload = buildPayloadV2(messageContent, model, chatId, parentId, effectiveFiles, systemMessage, tools, toolChoice, chatType, size, reasoningMode, hasDeclaredTools, historyNode);
        logDebug('=== PAYLOAD V2 ===\n' + JSON.stringify(payload, null, 2));
        logDebug(`Sending message to chat ${chatId} with parent_id: ${parentId || 'null'}`);

        const apiUrl = `${CHAT_API_URL}?chat_id=${chatId}`;
        // Tool routes pass no client callback (they need the whole answer to
        // parse tool calls). Give them an internal sink so the request streams
        // through Node instead of waiting on one 5-minute page.evaluate.
        // Non-stream text requests are collected through Node as well.
        const collectOnly = typeof onChunk !== 'function' && (options.collectOnly === true || chatType === 't2t');
        const streamChunk = collectOnly ? () => {} : onChunk;
        // Suppress live reasoning only on the nudge retry (where _toolRetryDone is set),
        // not on the first attempt — otherwise the user loses thinking output entirely.
        const streamReasoning = (collectOnly && options._toolRetryDone) ? null : (options.onReasoning || null);
        const apiOptions = { allowedToolNames, onCaptcha: options.onCaptcha, collectOnly, signal: options.signal };
        let response = await executeApiRequest(page, apiUrl, payload, authToken, streamChunk, streamReasoning, apiOptions);

        // One nudge retry max per request when tools were declared and model broke tool call format (or toolChoice requires one).
        // Undeclared built-in native calls (e.g. web_search) do NOT trigger a nudge
        // retry when the model answered normally in text.
        const canNudgeRetry = collectOnly || typeof onChunk !== 'function';
        if (response.success && !response.isTask && allowedToolNames && !options._toolRetryDone) {
            const first = finalizeToolCallsInResponse(response, allowedToolNames, requiredToolParams, toolChoice);
            const retryDecision = shouldRetryToolCall({ merged: first.merged, dropped: first.textDropped, toolChoice });
            // A soft nudge is a whole second generation: policy TOOL_SOFT_NUDGE decides if it is worth it.
            const softSkipped = retryDecision === 'soft' && !softNudgeAllowed(TOOL_SOFT_NUDGE, first.textDropped);
            if (softSkipped) logInfo(`[nudge] soft nudge skipped (TOOL_SOFT_NUDGE=${TOOL_SOFT_NUDGE}): ${first.textDropped.join('; ')}`);
            if (canNudgeRetry && retryDecision && !softSkipped && !options.signal?.aborted) {
                const names = forcedToolName(toolChoice) || Array.from(allowedToolNames).join(', ');
                const isSoft = retryDecision === 'soft';
                const isHallucinated = first.textDropped.some(isHallucinatedToolResultDrop);
                const prevDraft = String(response.data?.choices?.[0]?.message?.content || '').trim();
                const { retryMessage, retrySystem } = buildToolNudgeRetry({
                    messageContent,
                    systemMessage,
                    isSoft,
                    isHallucinated,
                    prevDraft,
                    names,
                    dropped: first.textDropped
                });
                const retryPayload = buildPayloadV2(retryMessage, model, chatId, parentId, effectiveFiles, retrySystem, tools, toolChoice, chatType, size, reasoningMode, hasDeclaredTools, historyNode);
                logWarn(`Tool call missing/broken; retrying once with ${isSoft ? 'soft' : 'hard'} nudge. dropped=${first.textDropped.join('; ') || 'none'}`);
                options = { ...options, _toolRetryDone: true };
                const nudgeStartedAt = Date.now();
                // Always suppress reasoning on nudge retry — the first attempt already streamed it.
                const retryStreamReasoning = null;
                const retryResponse = await executeApiRequest(page, apiUrl, retryPayload, authToken, streamChunk, retryStreamReasoning, apiOptions);
                if (retryResponse?.data) retryResponse.data._toolRetryDone = true;
                logInfo(`[nudge] ${isSoft ? 'soft' : 'hard'} retry took ${Date.now() - nudgeStartedAt}ms (extra generation)`);
                // Parse the retry — otherwise its tool call stays as text.
                const retryResult = finalizeToolCallsInResponse(retryResponse, allowedToolNames, requiredToolParams, toolChoice);

                // Fix C: for a soft-nudge retry, only adopt the new response if it produced
                // a real tool call. If the retry failed (network/500) or returned no tool call
                // (the model really was writing an explanation), keep the ORIGINAL response so
                // the client sees the full first answer rather than a one-liner like
                // "That was only an example." or a raw error message.
                if (isSoft) {
                    if (retryResponse.success && retryResult.merged.length > 0) {
                        // Retry produced a tool call — use it.
                        response = retryResponse;
                    } else {
                        // Retry produced no tool call or failed — restore original response.
                        logWarn('Soft-nudge retry produced no tool call; keeping original response.');
                        // first is already finalized into response; nothing to do.
                    }
                } else {
                    // Hard nudge: always adopt the retry response (caller expects a tool call).
                    response = retryResponse;
                }
            }
        } else if (response?.success && !response?.isTask && allowedToolNames) {
            finalizeToolCallsInResponse(response, allowedToolNames, requiredToolParams, toolChoice);
        }

        // Qwen occasionally ends the stream cleanly without a single token. Reporting that as success hands the client an
        // empty assistant message (and an agent loop ends silently): treat it as a failed attempt instead.
        if (response.success && !response.isTask && chatType === 't2t' && isEmptyAnswer(response.data)) {
            logWarn(`[empty-response] Qwen finished without any text or tool call (model=${model}, chat=${chatId || 'n/a'})`);
            response = {
                success: false,
                error: 'Qwen returned an empty response',
                emptyResponse: true,
                hasStreamedChunks: response.hasStreamedChunks,
                hasStreamedReasoning: response.hasStreamedReasoning
            };
        }

        if (response.success && response.isTask) {
            logInfo('Response with task detected (video generation)');
            logRaw(JSON.stringify(response.data));

            const taskId = extractTaskId(response.data);
            if (!taskId) {
                logError('Task ID not found in response');
                pagePool.releasePage(page);
                page = null;
                return { error: 'Task ID not found in response', chatId, rawResponse: response.data };
            }

            logInfo(`Task ID: ${taskId}`);

            if (!waitForCompletion) {
                logInfo('Returning task_id for client-side polling');
                pagePool.releasePage(page);
                page = null;
                return {
                    id: taskId,
                    object: 'chat.completion.task',
                    created: Math.floor(Date.now() / 1000),
                    model,
                    task_id: taskId,
                    chatId,
                    parentId: response.data.data?.parent_id || taskId,
                    status: 'processing',
                    message: 'Video generation task created. Use GET /api/tasks/status/:taskId for progress.'
                };
            }

            logInfo('Starting polling to get video...');
            const taskResult = await pollTaskStatus(taskId, page, authToken, TASK_POLL_MAX_ATTEMPTS, TASK_POLL_INTERVAL, { signal: options.signal });

            pagePool.releasePage(page);
            page = null;

            if (taskResult.aborted) {
                // The client left while the video was rendering: stop polling, keep the task id for a later status call.
                logInfo(`Task ${taskId}: client disconnected, polling stopped`);
                return { error: 'Client disconnected', aborted: true, chatId, task_id: taskId };
            }

            if (taskResult.success && taskResult.status === 'completed') {
                logInfo('Video successfully generated');
                const videoUrl = extractVideoUrl(taskResult.data);
                return {
                    id: taskId,
                    object: 'chat.completion',
                    created: Math.floor(Date.now() / 1000),
                    model,
                    choices: [{
                        index: 0,
                        message: { role: 'assistant', content: videoUrl || JSON.stringify(taskResult.data) },
                        finish_reason: 'stop'
                    }],
                    usage: taskResult.data.usage || { prompt_tokens: 0, output_tokens: 0, total_tokens: 0 },
                    response_id: taskId,
                    chatId,
                    parentId: taskId,
                    task_id: taskId,
                    video_url: videoUrl
                };
            }

            logError(`Failed to get video: ${taskResult.error}`);
            return { error: taskResult.error || 'Video generation failed', status: taskResult.status, chatId, task_id: taskId };
        }

        pagePool.releasePage(page);
        page = null;

        // Qwen may respond HTTP 200 with body {success:false, data:{code,details}}
        // (e.g. "Model not found") or WAF header {ret:["FAIL_..."]}.
        if (response.success && response.data) {
            const apiData = response.data;
            const wafBlocked = Array.isArray(apiData.ret) && typeof apiData.ret[0] === 'string' && apiData.ret[0].startsWith('FAIL_');
            if (apiData.success === false || wafBlocked) {
                const apiError = apiData.data || {};
                const errorMessage = apiError.details || apiError.code
                    || (wafBlocked ? `WAF: ${apiData.ret[0]}` : 'Qwen API returned error');
                const detailsStr = JSON.stringify(apiError || apiData).slice(0, 500);
                if ((parentId || typeof options.prepareFreshChat === 'function')
                    && isStaleChatOrParentError({ error: errorMessage, details: detailsStr })
                    && retryCount < MAX_RETRY_COUNT) {
                    return handleApiError({ success: false, error: errorMessage, details: detailsStr, errorBody: detailsStr }, tokenObj, message, model, chatId, parentId, files, retryCount, chatType, size, waitForCompletion, onChunk, options, tools, toolChoice, systemMessage);
                }
                logError(`Qwen API error: ${errorMessage}`);
                return { error: errorMessage, details: detailsStr, chatId };
            }
        }

        if (response.success) {
            logRaw(JSON.stringify(response.data));
            logInfo('Response received successfully');
            response.data.chatId = response.data.chatId || chatId;
            response.data.parentId = response.data.response_id || null;
            response.data.id = response.data.id || 'chatcmpl-' + Date.now();

            // Non-stream upstream responses may carry thinking in extra choices.
            if (response.data.choices?.[0]?.message && !response.data.choices[0].message.reasoning_content) {
                const upstreamReasoning = reasoningFromCompletion(response.data);
                if (upstreamReasoning) response.data.choices[0].message.reasoning_content = upstreamReasoning;
            }

            // Fallback: if streaming callback was not invoked, send content as single chunk.
            if (typeof onChunk === 'function' && response.data.choices?.[0]?.message?.content && !response.hasStreamedChunks) {
                onChunk(response.data.choices[0].message.content);
            }

            return response.data;
        }

        return handleApiError(response, tokenObj, message, model, chatId, parentId, files, retryCount, chatType, size, waitForCompletion, onChunk, options, tools, toolChoice, systemMessage);
    } catch (error) {
        logError('Error sending message', error);
        const text = String(error);
        // A thrown CDP error used to be returned verbatim to the client. Route
        // it through the same bounded fresh-chat retry as an evaluate error.
        if (isProtocolTimeoutError({ error: text })) {
            return handleApiError(
                { success: false, error: text, protocolTimeout: true, chatId },
                tokenObj, message, model, chatId, parentId, files, retryCount,
                chatType, size, waitForCompletion, onChunk, options, tools, toolChoice, systemMessage
            );
        }
        return { error: text, chatId };
    } finally {
        if (page) {
            pagePool.releasePage(page);
        }
    }
}

// --- Task response helpers -------------------------------------------------

function extractTaskId(data) {
    const firstMsg = data.data?.messages?.[0];
    if (firstMsg?.extra?.wanx?.task_id) return firstMsg.extra.wanx.task_id;
    return data.id || data.task_id || data.response_id || data.data?.message_id || null;
}

function findMediaUrl(value, extensions = ['.mp4', '.mov', '.webm', '.png', '.jpg', '.jpeg', '.webp']) {
    if (!value) return null;
    if (typeof value === 'string') {
        const direct = value.match(/https?:\/\/[^\s"'<>]+/g)?.find(url => extensions.some(ext => url.toLowerCase().includes(ext)));
        return direct || null;
    }
    if (Array.isArray(value)) {
        for (const item of value) {
            const found = findMediaUrl(item, extensions);
            if (found) return found;
        }
        return null;
    }
    if (typeof value === 'object') {
        const preferredKeys = ['video_url', 'image_url', 'url', 'content', 'result', 'output', 'data', 'message'];
        for (const key of preferredKeys) {
            if (key in value) {
                const found = findMediaUrl(value[key], extensions);
                if (found) return found;
            }
        }
        for (const item of Object.values(value)) {
            const found = findMediaUrl(item, extensions);
            if (found) return found;
        }
    }
    return null;
}

export function extractMediaUrl(value, type = 'any') {
    const extensions = type === 'video'
        ? ['.mp4', '.mov', '.webm']
        : type === 'image'
            ? ['.png', '.jpg', '.jpeg', '.webp']
            : ['.mp4', '.mov', '.webm', '.png', '.jpg', '.jpeg', '.webp'];
    return findMediaUrl(value, extensions);
}

function extractVideoUrl(taskData) {
    return extractMediaUrl(taskData, 'video');
}

export async function pollQwenTaskStatus(taskId, waitForCompletion = false, { signal = null } = {}) {
    if (signal?.aborted) return { error: 'Client disconnected', aborted: true, task_id: taskId };
    await ensureBrowserConnection();
    const browserContext = getBrowserContext();
    if (!browserContext) return { error: 'Browser is not initialized', task_id: taskId };

    const tokenObj = await resolveAuthToken(browserContext);
    if (!tokenObj?.token) return { error: 'Auth error: failed to get token', task_id: taskId };

    let page = null;
    try {
        page = await pagePool.getPage(browserContext);
        const result = waitForCompletion
            ? await pollTaskStatus(taskId, page, tokenObj.token, TASK_POLL_MAX_ATTEMPTS, TASK_POLL_INTERVAL, { signal })
            : await pollTaskStatus(taskId, page, tokenObj.token, 1, 0, { signal });
        if (result.aborted) return { error: 'Client disconnected', aborted: true, task_id: taskId };

        const mediaUrl = extractMediaUrl(result.data || result, 'video') || extractMediaUrl(result.data || result, 'image');
        return {
            task_id: taskId,
            success: result.success,
            status: result.status,
            error: result.error,
            video_url: extractMediaUrl(result.data || result, 'video'),
            image_url: extractMediaUrl(result.data || result, 'image'),
            media_url: mediaUrl,
            data: result.data
        };
    } finally {
        if (page) pagePool.releasePage(page);
    }
}

export async function clearPagePool() {
    await pagePool.clear();
}

export function getAuthToken() {
    return authToken;
}

// Recover from a 401 while creating a chat: wait for the rotated token
// in the live Qwen tab, or force a refresh by reloading the proxy-owned tab.
// Returns the token object to use for the retry, or null when nothing is left.
async function refreshTokenAfter401(browserContext, failedToken, tokenObj) {
    const fresh = await recoverBrowserToken(browserContext, failedToken || null);
    if (fresh) {
        authToken = fresh;
        saveAuthToken(fresh);
        logInfo('Refreshed browser token after chat-creation 401');
        return { ...(tokenObj || {}), id: 'browser', token: fresh, source: 'browser' };
    }
    return null;
}

// --- createChatV2 ----------------------------------------------------------

export async function createChatV2(model = DEFAULT_MODEL, title = 'New chat', retryCount = 0, chatType = 't2t', tokenObj = null, skipPageTokenSync = false, authRetried = false, options = {}) {
    // Stop before (or between) attempts: never start another POST /chats/new for a client that is gone.
    if (options.signal?.aborted) return { error: 'Client disconnected', aborted: true };
    let disposeAbortFetch = () => {};   // set once the POST is dispatched; the catch below releases it too
    await ensureBrowserConnection();
    const browserContext = getBrowserContext();
    if (!browserContext) return { error: 'Browser is not initialized' };

    // Single-account mode: always use browser tab token.
    if (!tokenObj) tokenObj = await resolveAuthToken(browserContext);
    if (tokenObj?.token) {
        authToken = tokenObj.token;
        logInfo('Using browser tab token for chat creation');
    }

    if (!authToken) {
        logInfo('Getting auth token for chat creation...');
        authToken = await extractAuthToken(browserContext);
        if (!authToken) return { error: 'Failed to get auth token' };
    }

    let page = null;
    const releasePage = () => {
        if (page) {
            pagePool.releasePage(page);
            page = null;
        }
    };
    try {
        page = await pagePool.getPage(browserContext);
        // On an auth retry the token was just refreshed/switched; do not let a
        // stale token still sitting in the page overwrite it.
        if (!skipPageTokenSync) await syncTokenFromPage(page);
        const requestToken = authToken;

        const payload = { title, models: [model], chat_mode: 'normal', chat_type: chatType, timestamp: Date.now() };
        // Stop can land during the awaits above (browser, tab, token, captcha preflight). forwardAbortToBrowserFetch fires at
        // once for an already-aborted signal, i.e. BEFORE the POST creates its controller, so the POST would go out with
        // nothing able to cancel it: bail out here instead.
        if (options.signal?.aborted) {
            releasePage();
            return { error: 'Client disconnected', aborted: true };
        }
        // Lets a client Stop reach the POST running inside the tab (forwardAbortToBrowserFetch), like the completion fetch.
        const abortId = `create-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const requestBody = { apiUrl: CREATE_CHAT_URL, payload, token: requestToken, headers: loadBaxiaHeaders() || null, abortId };
        disposeAbortFetch = forwardAbortToBrowserFetch(page, abortId, options.signal);

        const result = await page.evaluate(async (data) => {
            const abortCtl = new AbortController();
            window.__proxyAborts = window.__proxyAborts || {};
            window.__proxyAborts[data.abortId] = abortCtl;
            try {
                const headers = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${data.token}` };
                if (data.headers) {
                    for (const [k, v] of Object.entries(data.headers)) headers[k] = v;
                    headers['X-Request-Id'] = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));
                    headers['Authorization'] = `Bearer ${data.token}`;
                }
                const response = await fetch(data.apiUrl, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(data.payload),
                    signal: abortCtl.signal
                });
                // WAF sometimes answers HTTP 200 with HTML. `response.json()`
                // throws a SyntaxError and hides the real status/body, so read
                // text first and parse defensively (finding #4).
                const text = await response.text();
                let parsed = null;
                let jsonParseError = null;
                try { parsed = JSON.parse(text); } catch (e) { jsonParseError = String(e.message || e); }
                return {
                    success: response.ok && !jsonParseError,
                    status: response.status,
                    statusText: response.statusText,
                    errorBody: text.slice(0, 2000),
                    jsonParseError,
                    data: parsed
                };
            } catch (error) {
                return { success: false, error: error.toString() };
            } finally {
                if (window.__proxyAborts) delete window.__proxyAborts[data.abortId];
            }
        }, requestBody).finally(disposeAbortFetch);

        // Stop during the POST: the in-tab fetch was cancelled (or finished anyway). A chat that was created in time is
        // still handed back so the caller's abort path can clean it up; every failure/retry branch below is skipped.
        if (options.signal?.aborted && !(result.success && result.data?.success)) {
            releasePage();
            return { error: 'Client disconnected', aborted: true };
        }

        if (result.success && result.data?.success) {
            logInfo(`Chat created: ${result.data.data.id}`);
            releasePage();
            return { success: true, chatId: result.data.data.id, requestId: result.data.request_id, authRetried };
        }

        // WAF/captcha answers carry no `code`/`success:false`: e.g.
        // { ret:["FAIL_SYS_USER_VALIDATE..."], data:{ url:"..._____tmd_____/punish" } }
        // or an HTML challenge served with HTTP 200 (finding #4).
        const errorText = String(result.errorBody || result.error || '');

        // Silent WAF rejection (gotcha #52): a punish URL in the body does NOT
        // mean a captcha is on screen. Only notify/wait when a stable VISIBLE
        // captcha signal exists; otherwise retry silently, bounded.
        if (isWafRejectionResponse({ ...result, errorBody: errorText })) {
            const visibleSignal = await readStableCaptchaSignal(page);
            if (visibleSignal) {
                notifyCaptcha(visibleSignal, 'create-chat');
                const cleared = await waitForCreateChatCaptcha(page, options);
                if (options.signal?.aborted) {
                    releasePage();
                    return { error: 'Client disconnected', aborted: true };
                }
                if (cleared && retryCount < MAX_RETRY_COUNT) {
                    logWarn(`Captcha solved during chat creation; retrying (${retryCount + 1}/${MAX_RETRY_COUNT})`);
                    await delay(RETRY_DELAY);
                    releasePage();
                    return createChatV2(model, title, retryCount + 1, chatType, tokenObj, skipPageTokenSync, authRetried, options);
                }
                if (!cleared) logWarn('Captcha not solved before timeout during chat creation');
                releasePage();
                return { error: CAPTCHA_NOTICE, captcha: true, verification: true };
            }
            logWarn(`[waf-rejection] chat creation rejected (attempt ${retryCount + 1}/${MAX_RETRY_COUNT}) ${wafRejectionExcerpt({ errorBody: errorText })}`);
            if (retryCount < MAX_RETRY_COUNT) {
                await delay(RETRY_DELAY);
                releasePage();
                return createChatV2(model, title, retryCount + 1, chatType, tokenObj, skipPageTokenSync, authRetried, options);
            }
            releasePage();
            return { error: 'Qwen rejected chat creation at the WAF layer (no captcha was shown). Please retry shortly.' };
        }

        // Real challenge delivered as the response body (HTML verification
        // page, /report pointer): wait for the user, then retry (finding #4).
        if (isCaptchaResponse({ ...result, errorBody: errorText })) {
            notifyCaptcha('create-chat', 'create-chat');
            const cleared = await waitForCreateChatCaptcha(page, options);
            if (options.signal?.aborted) {
                releasePage();
                return { error: 'Client disconnected', aborted: true };
            }
            if (cleared && retryCount < MAX_RETRY_COUNT) {
                logWarn(`Captcha solved during chat creation; retrying (${retryCount + 1}/${MAX_RETRY_COUNT})`);
                await delay(RETRY_DELAY);
                releasePage();
                return createChatV2(model, title, retryCount + 1, chatType, tokenObj, skipPageTokenSync, authRetried, options);
            }
            if (!cleared) logWarn('Captcha not solved before timeout during chat creation');
            releasePage();
            return { error: CAPTCHA_NOTICE, captcha: true, verification: true };
        }

        if (isUnauthorizedResult(result)) {
            logWarn(`Chat creation unauthorized (401), attempt ${retryCount + 1}`);
            if (result.errorBody) logWarn(`401 response body: ${String(result.errorBody).slice(0, 300)}`);
            const unauthorizedError = { error: 'Qwen session expired (401). Re-authenticate in the Chrome tab.', status: 401, unauthorized: true };
            if (retryCount >= MAX_RETRY_COUNT) {
                logError('Chat creation 401 retries exhausted.');
                return unauthorizedError;
            }
            const refreshed = await refreshTokenAfter401(browserContext, requestToken, tokenObj);
            if (!refreshed) {
                logError('Token expired and refresh failed.');
                return unauthorizedError;
            }
            // Keep the caller (sendMessage) on the same token we use to retry
            // so chat creation and message sending stay consistent.
            tokenObj = refreshed;
            logInfo(`Retrying chat creation with refreshed token (attempt ${retryCount + 2})`);
            releasePage();
            return createChatV2(model, title, retryCount + 1, chatType, tokenObj, true, true, options);
        }

        // Shared classifier (gotcha #36): HTTP 429 and HTTP 200 error bodies
        // (success:false / data.code) must surface a real status + message.
        // Before this, a 200 body with an error fell through to "Unknown error"
        // and a 429 dumped the raw JSON body at the client. Unauthorized bodies
        // were already handled above (retryable, gotcha #8).
        const classified = result.success ? classifyJsonErrorBody(result.data, isQuotaLimitDelta) : null;
        if (result.status === 429 || classified?.status === 429) {
            if (classified?.quotaLimited) {
                return { error: quotaLimitMessage(model), status: 429, quotaLimited: true };
            }
            return { error: rateLimitMessage(result.errorBody || result.data), status: 429 };
        }
        if (classified) {
            const body = result.data || {};
            const code = body?.data?.code || body?.code || body?.data?.error || body?.error;
            return { error: `Qwen chat creation failed: ${code || 'unknown error'}`, status: classified.status };
        }

        const isTransient = result.status >= 500 && result.status < 600;
        const isNetworkError = isRetryableNetworkError(result);
        if ((isTransient || isNetworkError) && retryCount < MAX_RETRY_COUNT) {
            logWarn(`Chat creation: ${result.status || result.error || 'network error'}, retry ${retryCount + 1}/${MAX_RETRY_COUNT} after ${RETRY_DELAY}ms...`);
            await delay(RETRY_DELAY);
            releasePage();
            return createChatV2(model, title, retryCount + 1, chatType, tokenObj, false, false, options);
        }

        const cleanError = (isTransient || isNetworkError)
            ? `Qwen API unavailable${result.status ? ` (${result.status})` : ''}. Please try again later.`
            : (result.errorBody || result.error || 'Unknown error');
        logError(`Error creating chat: ${result.status || 'unknown'} (attempt ${retryCount + 1})`);
        return { error: cleanError, ...(result.status ? { status: result.status } : {}) };
    } catch (error) {
        disposeAbortFetch();   // a synchronous throw from page.evaluate skips the .finally above
        // Stop while the attempt was failing (e.g. the cancelled POST): not an error, and no protocol-timeout retry
        if (options.signal?.aborted) {
            releasePage();
            return { error: 'Client disconnected', aborted: true };
        }
        logError('Error creating chat', error);
        const text = String(error);
        // A frozen tab can also time out while creating the chat (seen at
        // 13:12 -> 13:17 in the log). Give it one bounded retry on a new page.
        if (isProtocolTimeoutError({ error: text }) && retryCount < MAX_RETRY_COUNT) {
            logWarn(`Chat creation protocol timeout; retrying (${retryCount + 1}/${MAX_RETRY_COUNT})`);
            await delay(RETRY_DELAY);
            releasePage();
            return createChatV2(model, title, retryCount + 1, chatType, tokenObj, false, false, options);
        }
        const protocolTimeout = isProtocolTimeoutError({ error: text });
        return {
            error: protocolTimeout ? 'Qwen browser did not respond in time. Please retry shortly.' : text,
            protocolTimeout
        };
    } finally {
        if (page) {
            pagePool.releasePage(page);
        }
    }
}


