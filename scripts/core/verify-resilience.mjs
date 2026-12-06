// Offline checks for transient network retry + captcha notification plumbing.
// No browser, network or notification process is started.
import './isolate-test-logs.mjs';
import assert from 'node:assert/strict';
import {
    CAPTCHA_NOTICE,
    isRetryableNetworkError,
    shouldRetryNetworkError,
    detectCaptchaSignal,
    isCaptchaResponse,
    isChatInProgress,
    isProtocolTimeoutError,
    isNodeStreamTimeout,
    isVisibleBox,
    errorTypeForResult,
    nonStreamErrorBody,
    applyRetryReasoningSuppression,
    resolveChatOwnership,
    chatIdSurvivesCleanup,
    isStaleWafPunishFrameUrl,
    advanceCaptchaSignalDebounce,
    isCaptchaChallengeBodyText,
    isWafRejectionResponse,
    shouldRetryWafRejection,
    isCaptchaVisibleBox,
    isCaptchaNotifyThrottled
} from '../../src/api/resilience.js';
import { notificationCommand } from '../../src/utils/notify.js';

let checks = 0;
function check(name, fn) {
    fn();
    checks++;
    console.log(`  ok - ${name}`);
}

console.log('Network error detection:');
check('browser fetch TypeError is retryable', () => {
    assert.equal(isRetryableNetworkError({ success: false, error: 'TypeError: network error' }), true);
});
check('node fetch failure is retryable', () => {
    assert.equal(isRetryableNetworkError({ success: false, error: 'TypeError: fetch failed' }), true);
});
check('socket hang up is retryable', () => {
    assert.equal(isRetryableNetworkError({ error: 'Error: socket hang up' }), true);
});
check('HTTP 500 is not a network retry', () => {
    assert.equal(isRetryableNetworkError({ status: 500, errorBody: 'oops' }), false);
});
check('partially streamed answer is never replayed', () => {
    assert.equal(isRetryableNetworkError({ error: 'TypeError: network error', hasStreamedChunks: true }), false);
});
check('captcha response is not treated as a network error', () => {
    assert.equal(isRetryableNetworkError({ captcha: true, error: 'network error' }), false);
});
check('retry budget is respected', () => {
    assert.equal(shouldRetryNetworkError({ error: 'network error' }, 2, 3), true);
    assert.equal(shouldRetryNetworkError({ error: 'network error' }, 3, 3), false);
});

console.log('Captcha signal detection:');
check('WAF report URL is detected', () => {
    assert.equal(detectCaptchaSignal({ url: 'https://chat.qwen.ai/_____tmd_____/report?x=1' }), 'slider');
});
check('slider captcha DOM marker is detected', () => {
    assert.equal(detectCaptchaSignal({ text: 'Please slide nc_1_nocaptcha to verify' }), 'slider');
});
check('Verification page title is detected', () => {
    assert.equal(detectCaptchaSignal({ title: 'Verification - Qwen' }), 'verification');
});
check('Chinese slider marker is detected', () => {
    assert.equal(detectCaptchaSignal({ text: '请完成安全验证后继续' }), 'slider');
});
check('plain chat page is not a captcha', () => {
    assert.equal(detectCaptchaSignal({ url: 'https://chat.qwen.ai/c/abc', title: 'Qwen', text: 'Hello there' }), null);
});
check('captcha HTML in an upstream error is recognized', () => {
    assert.equal(isCaptchaResponse({ errorBody: '<html>Verification required</html>' }), true);
});
check('notice tells the user what to do', () => {
    assert.match(CAPTCHA_NOTICE, /resolve captcha/i);
});
check('hidden captcha iframe (0x0) is not an active captcha', () => {
    // Qwen leaves a 0x0 baxia-dialog-content iframe after the slider is solved.
    assert.equal(isVisibleBox(null), false);
    assert.equal(isVisibleBox({ width: 0, height: 0 }), false);
    assert.equal(isVisibleBox({ width: 120, height: 80 }), true);
});

console.log('Body-text challenge detection:');
const chatTitles = [
    'Baxia Slider Captcha Solver',
    'Baxia Captcha Solver Debugging',
    'Captcha Auto-Solve Baxia',
    'Baxia Captcha Auto-Solver'
].join('\n');
check('broad detector matches chat titles (reason the strict helper exists)', () => {
    assert.equal(detectCaptchaSignal({ text: chatTitles }), 'slider');
});
check('chat titles mentioning captcha are not a challenge', () => {
    assert.equal(isCaptchaChallengeBodyText(chatTitles), null);
});
check('explicit slider instruction is a challenge', () => {
    assert.equal(isCaptchaChallengeBodyText('Please complete the slider captcha to continue'), 'slider');
});
check('human verification instruction is a challenge', () => {
    assert.equal(isCaptchaChallengeBodyText('Verify you are human'), 'verification');
});
check('verification required is a challenge', () => {
    assert.equal(isCaptchaChallengeBodyText('Verification required'), 'verification');
});
check('security check is a challenge', () => {
    assert.equal(isCaptchaChallengeBodyText('Security check'), 'verification');
});
check('Chinese slider instruction is a challenge', () => {
    assert.equal(isCaptchaChallengeBodyText('请完成安全验证后继续'), 'slider');
});
check('qwen-web2api dialog phrases are challenges', () => {
    assert.equal(isCaptchaChallengeBodyText('Slide to verify'), 'slider');
    assert.equal(isCaptchaChallengeBodyText('Drag the slider to continue'), 'slider');
    assert.equal(isCaptchaChallengeBodyText('Are you a robot?'), 'verification');
});

console.log('Stale WAF /punish iframe filtering:');
const stalePunishUrl = 'https://chat.qwen.ai//api/v2/chat/completions/_____tmd_____/punish?x5secdata=abc';
check('stale /punish iframe URL is recognized as stale', () => {
    assert.equal(isStaleWafPunishFrameUrl(stalePunishUrl), true);
});
check('live /report captcha URL is NOT filtered', () => {
    const reportUrl = 'https://chat.qwen.ai/_____tmd_____/report?x=1';
    assert.equal(isStaleWafPunishFrameUrl(reportUrl), false);
    assert.equal(detectCaptchaSignal({ url: reportUrl }), 'slider');
});
check('ordinary URLs and empty input are not stale punish frames', () => {
    assert.equal(isStaleWafPunishFrameUrl('https://chat.qwen.ai/c/abc'), false);
    assert.equal(isStaleWafPunishFrameUrl(''), false);
});
check('generic detector still matches /punish, so the filter is required', () => {
    assert.equal(detectCaptchaSignal({ url: stalePunishUrl }), 'slider');
});

console.log('WAF rejection bodies are NOT captchas (gotcha #52):');
// Exact shape of the four false desktop alerts from logs/combined.log
// 2026-11-30 23:55:34 / 23:55:47 / 23:56:03 / 23:56:19.
const wafRejectionBody = '{"ret":["FAIL_SYS_USER_VALIDATE","RGV587_ERROR::SM::boom"],"data":{"url":"https://chat.qwen.ai:443//api/v2/chat/completions/_____tmd_____/punish?x5secdata=abc&x5step=2&action=captcha&pureCaptcha="}}';
check('logged WAF body is recognized as a WAF rejection', () => {
    assert.equal(isWafRejectionResponse({ errorBody: wafRejectionBody }), true);
});
check('logged WAF body is NOT a captcha response (no popup, no verification flag)', () => {
    assert.equal(isCaptchaResponse({ errorBody: wafRejectionBody }), false);
});
check('FAIL_SYS_* code alone is a WAF rejection', () => {
    assert.equal(isWafRejectionResponse({ errorBody: '{"ret":["FAIL_SYS_TOKEN_INVALID"]}' }), true);
});
check('RGV587 code alone is a WAF rejection', () => {
    assert.equal(isWafRejectionResponse({ errorBody: 'RGV587_ERROR::SM::retry later' }), true);
});
check('punish redirect inside data.url counts as a WAF rejection', () => {
    assert.equal(isWafRejectionResponse({ errorBody: '{"data":{"url":"https://chat.qwen.ai/_____tmd_____/punish?a=1"}}' }), true);
});
check('live /report challenge is NOT a WAF rejection and stays a captcha', () => {
    const report = { errorBody: '<html><a href="/_____tmd_____/report?x=1">challenge</a></html>' };
    assert.equal(isWafRejectionResponse(report), false);
    assert.equal(isCaptchaResponse(report), true);
});
check('plain verification text is NOT a WAF rejection and stays a captcha', () => {
    const challenge = { errorBody: 'Please verify you are human to continue' };
    assert.equal(isWafRejectionResponse(challenge), false);
    assert.equal(isCaptchaResponse(challenge), true);
});
check('explicit captcha/verification flags win over a WAF-shaped body', () => {
    assert.equal(isWafRejectionResponse({ captcha: true, errorBody: wafRejectionBody }), false);
    assert.equal(isCaptchaResponse({ captcha: true, errorBody: wafRejectionBody }), true);
    assert.equal(isCaptchaResponse({ verification: true, errorBody: wafRejectionBody }), true);
});
check('WAF rejection retries are bounded by MAX_RETRY_COUNT', () => {
    assert.equal(shouldRetryWafRejection({ errorBody: wafRejectionBody }, 0, 3), true);
    assert.equal(shouldRetryWafRejection({ errorBody: wafRejectionBody }, 2, 3), true);
    assert.equal(shouldRetryWafRejection({ errorBody: wafRejectionBody }, 3, 3), false);
});
check('non-WAF responses are never retried by the WAF helper', () => {
    assert.equal(shouldRetryWafRejection({ error: 'TypeError: network error' }, 0, 3), false);
    assert.equal(shouldRetryWafRejection({ captcha: true, errorBody: wafRejectionBody }, 0, 3), false);
});

console.log('Captcha box size threshold (qwen-web2api 40x24):');
check('tiny, zero and missing boxes are not captcha boxes', () => {
    assert.equal(isCaptchaVisibleBox(null), false);
    assert.equal(isCaptchaVisibleBox({ width: 0, height: 0 }), false);
    assert.equal(isCaptchaVisibleBox({ width: 39, height: 24 }), false);
    assert.equal(isCaptchaVisibleBox({ width: 40, height: 23 }), false);
});
check('captcha-sized boxes pass the threshold', () => {
    assert.equal(isCaptchaVisibleBox({ width: 40, height: 24 }), true);
    assert.equal(isCaptchaVisibleBox({ width: 320, height: 180 }), true);
});

console.log('Captcha notification cooldown:');
check('the first notification is never throttled', () => {
    assert.equal(isCaptchaNotifyThrottled(0, 1_000_000, 120_000), false);
    assert.equal(isCaptchaNotifyThrottled(null, 1_000_000, 120_000), false);
});
check('a second popup inside the cooldown window is suppressed', () => {
    assert.equal(isCaptchaNotifyThrottled(1_000_000, 1_060_000, 120_000), true);
});
check('the window ends exactly at the cooldown boundary', () => {
    assert.equal(isCaptchaNotifyThrottled(1_000_000, 1_119_999, 120_000), true);
    assert.equal(isCaptchaNotifyThrottled(1_000_000, 1_120_000, 120_000), false);
});
check('cooldown <= 0 disables throttling', () => {
    assert.equal(isCaptchaNotifyThrottled(1_000_000, 1_000_001, 0), false);
});

console.log('Captcha signal debounce:');
check('one signal is not stable, two consecutive signals are stable', () => {
    const first = advanceCaptchaSignalDebounce({}, 'slider', 2);
    assert.equal(first.signal, 'slider');
    assert.equal(first.count, 0);
    assert.equal(first.stable, false);
    const second = advanceCaptchaSignalDebounce(first, 'slider', 2);
    assert.equal(second.count, 1);
    assert.equal(second.stable, true);
});
check('null signal clears the streak', () => {
    let state = advanceCaptchaSignalDebounce({}, 'slider', 2);
    state = advanceCaptchaSignalDebounce(state, null, 2);
    assert.equal(state.signal, null);
    assert.equal(state.count, 0);
    assert.equal(state.stable, false);
});
check('a different signal resets count to 0', () => {
    const first = advanceCaptchaSignalDebounce({}, 'slider', 2);
    const changed = advanceCaptchaSignalDebounce(first, 'verification', 2);
    assert.equal(changed.signal, 'verification');
    assert.equal(changed.count, 0);
    assert.equal(changed.stable, false);
});
check('required=1 is stable on the first signal', () => {
    const state = advanceCaptchaSignalDebounce({}, 'slider', 1);
    assert.equal(state.count, 0);
    assert.equal(state.stable, true);
});
check('interleaved flickers never reach stable', () => {
    let state = {};
    for (const signal of ['slider', 'verification', 'slider', null, 'slider']) {
        state = advanceCaptchaSignalDebounce(state, signal, 2);
        assert.equal(state.stable, false);
    }
});

console.log('Qwen CHAT_IN_PROGRESS recovery:');
check('500 CHAT_IN_PROGRESS body is recognized', () => {
    assert.equal(isChatInProgress({ status: 500, errorBody: '{"success":false,"data":{"code":"CHAT_IN_PROGRESS","details":"The chat is in progress!"}}' }), true);
});
check('ordinary 500 is not misclassified', () => {
    assert.equal(isChatInProgress({ status: 500, errorBody: '{"data":{"code":"Internal_Server_Error"}}' }), false);
});

console.log('Puppeteer protocol timeout detection:');
check('Runtime.callFunctionOn timeout is recognized', () => {
    assert.equal(isProtocolTimeoutError({
        success: false,
        error: 'ProtocolError: Runtime.callFunctionOn timed out. Increase the \'protocolTimeout\' setting in launch/connect calls for a higher timeout if needed.'
    }), true);
});
check('closed CDP target is recognized', () => {
    assert.equal(isProtocolTimeoutError({ error: 'TargetCloseError: Protocol error (Runtime.callFunctionOn): Target closed' }), true);
});
check('ordinary errors and partial streams are not protocol timeouts', () => {
    assert.equal(isProtocolTimeoutError({ error: 'TypeError: network error' }), false);
    assert.equal(isProtocolTimeoutError({ status: 500, errorBody: 'oops' }), false);
    assert.equal(isProtocolTimeoutError({ error: 'Runtime.callFunctionOn timed out', hasStreamedChunks: true }), false);
    assert.equal(isProtocolTimeoutError({ captcha: true, error: 'Runtime.callFunctionOn timed out' }), false);
});

console.log('Node fetch timeout detection:');
check('AbortSignal.timeout on node stream is recognized', () => {
    assert.equal(isNodeStreamTimeout({ nodeTimeout: true, error: 'TimeoutError: The operation was aborted due to timeout' }), true);
});
check('ordinary network errors and partial streams are not node timeouts', () => {
    assert.equal(isNodeStreamTimeout({ error: 'TypeError: network error' }), false);
    assert.equal(isNodeStreamTimeout({ nodeTimeout: true, hasStreamedChunks: true }), false);
    assert.equal(isNodeStreamTimeout({ nodeTimeout: true, status: 500 }), false);
    assert.equal(isNodeStreamTimeout({ nodeTimeout: true, captcha: true }), false);
});

console.log('Desktop notification commands:');
const win = notificationCommand('win32', 'FreeQwenApi', CAPTCHA_NOTICE);
check('Windows uses PowerShell with the message', () => {
    assert.equal(win.cmd, 'powershell.exe');
    assert.equal(win.args[1], '-Command');
    assert.match(win.args[2], /MessageBox/);
    assert.match(win.args[2], /resolve captcha/i);
    assert.ok(!win.args.includes('-NonInteractive'));
});
const mac = notificationCommand('darwin', 'FreeQwenApi', CAPTCHA_NOTICE);
check('macOS uses osascript display notification', () => {
    assert.equal(mac.cmd, 'osascript');
    assert.match(mac.args[1], /display notification/);
});
const linux = notificationCommand('linux', 'FreeQwenApi', CAPTCHA_NOTICE);
check('Linux uses notify-send', () => {
    assert.equal(linux.cmd, 'notify-send');
    assert.match(linux.args[1], /resolve captcha/i);
});
check('quotes are stripped from notification text', () => {
    const spec = notificationCommand('darwin', 'A"B', "it's fine");
    assert.doesNotMatch(spec.args[1], /["']{2}/);
});
check('unsupported platform is a no-op', () => {
    assert.equal(notificationCommand('freebsd', 'title', 'message'), null);
});

console.log('Node stream early failure:');
const {
    executeApiRequestWithNodeStreaming
} = await import('../../src/api/chat.js');
const savedFetch = globalThis.fetch;
let earlyFailure;
try {
    globalThis.fetch = async () => { throw new TypeError('network error'); };
    earlyFailure = await executeApiRequestWithNodeStreaming(
        'https://example.invalid/api/v2/chat/completions',
        { stream: true, model: 'test' },
        'test-token',
        null
    );
} finally {
    globalThis.fetch = savedFetch;
}
check('early fetch failure returns a structured result (no ReferenceError)', () => {
    assert.equal(earlyFailure.success, false);
    assert.equal(earlyFailure.hasStreamedChunks, false);
    assert.equal(earlyFailure.hasStreamedReasoning, false);
    assert.equal(earlyFailure.nodeTimeout, false);
    assert.match(earlyFailure.error, /network error/);
});

console.log('Thinking retry deduplication & 429 propagation:');
{
    const encoder = new TextEncoder();
    const body = new ReadableStream({
        async pull(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"THOUGHT-1","phase":"thinking"}}]}\n\n'));
            await new Promise(r => setTimeout(r, 10));
            controller.error(new TypeError('network error mid-stream'));
        }
    });
    const saved = globalThis.fetch;
    let midFail;
    const thoughts = [];
    try {
        globalThis.fetch = async () => new Response(body, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' }
        });
        midFail = await executeApiRequestWithNodeStreaming(
            'https://example.invalid/api/v2/chat/completions',
            { stream: true, model: 'test' },
            'test-token',
            null,
            (t) => thoughts.push(t)
        );
    } finally {
        globalThis.fetch = saved;
    }
    check('catch path after reasoning streamed sets hasStreamedReasoning=true and suppresses retry onReasoning', () => {
        assert.equal(midFail.success, false);
        assert.deepEqual(thoughts, ['THOUGHT-1']);
        assert.equal(midFail.hasStreamedReasoning, true);
        const retryOpts = applyRetryReasoningSuppression({ onReasoning: () => {} }, midFail);
        assert.equal(retryOpts.onReasoning, null);
    });
}

check('nonStreamErrorBody propagates 429 status instead of defaulting to 500', () => {
    const out = nonStreamErrorBody({ error: 'Rate limited', status: 429 });
    assert.equal(out.status, 429);
    assert.equal(out.body.error.type, 'rate_limit_error');
    const fallback = nonStreamErrorBody({ error: 'Boom' });
    assert.equal(fallback.status, 500);
});

check('errorTypeForResult maps 429 and quotaLimited to rate_limit_error', () => {
    assert.equal(errorTypeForResult({ status: 429 }), 'rate_limit_error');
    assert.equal(errorTypeForResult({ quotaLimited: true }), 'rate_limit_error');
    assert.equal(errorTypeForResult({ status: 500 }), 'server_error');
    assert.equal(errorTypeForResult({ error: 'Boom' }), 'server_error');
});

console.log('\nChat ownership across same-chat retries (G2):');
check('resolveChatOwnership: no chatId, no prior flag -> proxy owns', () => {
    assert.equal(resolveChatOwnership(null, undefined), true);
});
check('resolveChatOwnership: no chatId, prior false -> proxy owns (fresh-chat retry)', () => {
    assert.equal(resolveChatOwnership(null, false), true);
});
check('resolveChatOwnership: no chatId, prior true -> proxy owns', () => {
    assert.equal(resolveChatOwnership(null, true), true);
});
check('resolveChatOwnership: client chatId, no prior flag -> not owned', () => {
    assert.equal(resolveChatOwnership('chat_client', undefined), false);
});
check('resolveChatOwnership: same-chat retry keeps prior true', () => {
    assert.equal(resolveChatOwnership('chat_proxy', true), true);
});
check('resolveChatOwnership: same-chat retry keeps prior false', () => {
    assert.equal(resolveChatOwnership('chat_client', false), false);
});

console.log('\nChat-id stripping mirrors cleanup (G3):');
const successResult = { chatId: 'chat_x', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }] };
const failedResult = { chatId: 'chat_x', error: 'boom', choices: [] };
check('G3: mode failed + success -> chatId survives', () => {
    assert.equal(chatIdSurvivesCleanup(successResult, { deleteFailed: true }), true);
});
check('G3: mode failed + error -> chatId stripped', () => {
    assert.equal(chatIdSurvivesCleanup(failedResult, { deleteFailed: true }), false);
});
check('G3: mode all + success -> chatId stripped', () => {
    assert.equal(chatIdSurvivesCleanup(successResult, { autoDeleteAll: true }), false);
});
check('G3: keepChat -> chatId survives regardless of mode', () => {
    assert.equal(chatIdSurvivesCleanup(successResult, { autoDeleteAll: true, keepChat: true }), true);
});
check('G3: isMeta -> chatId survives regardless of mode', () => {
    assert.equal(chatIdSurvivesCleanup(successResult, { deleteFailed: true, isMeta: true }), true);
});

const TOTAL = 7 + 8 + 2 + 3 + 2 + 5 + 1 + 3 + 6 + 5 + 4 + 5 + 7 + 17;
console.log(`\nchecks: ${checks}`);
console.log(checks === TOTAL ? 'PASS' : `FAIL (expected ${TOTAL} checks, got ${checks})`);
process.exit(checks === TOTAL ? 0 : 1);
