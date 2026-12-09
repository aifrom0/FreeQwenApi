// Offline checks for the UX findings patch (gotchas #53-#57).
// Pure helpers only: no browser, no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    isContextOverflowError,
    errorResponseStatus,
    errorTypeForResult,
    errorCodeForResult,
    nonStreamErrorBody,
    retryWouldDuplicateOutput,
    abortSignalPromise,
    forwardAbortToBrowserFetch,
    stripApiVersion
} from '../../src/api/resilience.js';
import { softNudgeAllowed, toolChoiceRequiresCall, describeMissingToolCall } from '../../src/api/toolCalls.js';

let checks = 0;
function check(name, fn) {
    fn();
    checks++;
    console.log(`  ok - ${name}`);
}

const MID = 'mid-sentence tool_call block ignored (preceded by text on same line)';
const BARE = 'bare-json-after-prose: tool call JSON found after prose - please place it in a ```tool_call block';

console.log('Soft nudge policy (TOOL_SOFT_NUDGE):');
check('all: nudges on a mid-sentence drop', () => assert.equal(softNudgeAllowed('all', [MID]), true));
check('bare (default): skips a mid-sentence drop', () => assert.equal(softNudgeAllowed('bare', [MID]), false));
check('bare: nudges on bare-json-after-prose', () => assert.equal(softNudgeAllowed('bare', [BARE]), true));
check('bare: one bare drop among others is enough', () => assert.equal(softNudgeAllowed('bare', [MID, BARE]), true));
check('off: never nudges', () => assert.equal(softNudgeAllowed('off', [BARE]), false));
check('unknown mode behaves like bare', () => {
    assert.equal(softNudgeAllowed('weird', [BARE]), true);
    assert.equal(softNudgeAllowed('weird', [MID]), false);
    assert.equal(softNudgeAllowed(undefined, [MID]), false);
});

console.log('Context overflow classification:');
check('DashScope-style message is overflow', () => {
    assert.equal(isContextOverflowError({ error: 'Range of input length should be [1, 129024]' }), true);
});
check('"too long" in errorBody is overflow', () => {
    assert.equal(isContextOverflowError({ error: 'Request failed', errorBody: '{"message":"Input is too long"}' }), true);
});
check('429 and quotaLimited are never overflow', () => {
    assert.equal(isContextOverflowError({ status: 429, error: 'rate limit: too long a wait' }), false);
    assert.equal(isContextOverflowError({ quotaLimited: true, error: 'token limit reached today' }), false);
});
check('unrelated "too long" / "exceeds maximum" errors are not overflow', () => {
    for (const error of ['Navigation took too long', 'filename too long', 'Request header too long',
        'The task exceeds the maximum number of concurrent chats', 'exceeds maximum retries']) {
        assert.equal(isContextOverflowError({ error }), false, error);
    }
    assert.equal(isContextOverflowError({ error: 'Message exceeds context window' }), true);
    assert.equal(isContextOverflowError({ error: "This model's maximum context length is 8192 tokens" }), true);
});
check('401 and unrelated errors are not overflow', () => {
    assert.equal(isContextOverflowError({ status: 401, error: 'Unauthorized: token too long ago' }), false);
    assert.equal(isContextOverflowError({ error: 'TypeError: network error' }), false);
    assert.equal(isContextOverflowError({}), false);
    assert.equal(isContextOverflowError(null), false);
});
check('overflow maps to 400 / invalid_request_error / context_length_exceeded', () => {
    const r = { error: 'Range of input length should be [1, 129024]' };
    assert.equal(errorResponseStatus(r), 400);
    assert.equal(errorTypeForResult(r), 'invalid_request_error');
    assert.equal(errorCodeForResult(r), 'context_length_exceeded');
});
check('ordinary failures keep their old mapping (500, server_error, no code)', () => {
    assert.equal(errorResponseStatus({ error: 'boom' }), 500);
    assert.equal(errorResponseStatus({ status: 502, error: 'bad gateway' }), 502);
    assert.equal(errorTypeForResult({ error: 'boom' }), 'server_error');
    assert.equal(errorCodeForResult({ error: 'boom' }), null);
    assert.equal(errorTypeForResult({ quotaLimited: true }), 'rate_limit_error');
});
check('nonStreamErrorBody carries the overflow code, and only then', () => {
    const over = nonStreamErrorBody({ error: 'Input is too long' });
    assert.equal(over.status, 400);
    assert.equal(over.body.error.code, 'context_length_exceeded');
    const plain = nonStreamErrorBody({ error: 'boom' });
    assert.equal(plain.status, 500);
    assert.equal('code' in plain.body.error, false);
});

console.log('Router shape:');
check('routes.js has no dead /v1/chat/completions handler (router.use strips /v1)', () => {
    const src = fs.readFileSync(new URL('../../src/api/routes.js', import.meta.url), 'utf8');
    assert.equal(/router\.post\('\/v1\/chat\/completions'/.test(src), false);
    assert.equal(/router\.post\('\/chat\/completions'/.test(src), true);
});

async function checkAsync(name, fn) {
    await fn();
    checks++;
    console.log(`  ok - ${name}`);
}
const readSrc = rel => fs.readFileSync(new URL(`../../src/api/${rel}`, import.meta.url), 'utf8');

console.log('Mandatory tool_choice (#58):');
check('required and a named function demand a call; auto/none/unset/nameless object do not', () => {
    assert.equal(toolChoiceRequiresCall('required'), true);
    assert.equal(toolChoiceRequiresCall({ type: 'function', function: { name: 'read_file' } }), true);
    assert.equal(toolChoiceRequiresCall({ name: 'read_file' }), true);
    for (const choice of ['auto', 'none', undefined, null, {}, { type: 'function' }]) {
        assert.equal(toolChoiceRequiresCall(choice), false, JSON.stringify(choice));
    }
});
check('describeMissingToolCall: dropped calls, forced name, required', () => {
    assert.equal(describeMissingToolCall(['a', 'b'], 'required'), 'Invalid tool call: a; b');
    assert.match(describeMissingToolCall([], { type: 'function', function: { name: 'read_file' } }), /forces "read_file".*text only/);
    assert.match(describeMissingToolCall([], 'required'), /"required".*text only/);
});
check('routes.js enforces it on BOTH the stream and the non-stream path (wiring)', () => {
    const src = readSrc('routes.js');
    assert.equal((src.match(/toolChoiceRequiresCall\(tool_choice\)/g) || []).length, 2);
    assert.equal((src.match(/describeMissingToolCall\(/g) || []).length, 2);
});

console.log('No retry once content was delivered (#59):');
check('retryWouldDuplicateOutput is true only when real content reached the client', () => {
    assert.equal(retryWouldDuplicateOutput({ hasStreamedChunks: true }), true);
    for (const response of [{ hasStreamedChunks: false }, { hasStreamedReasoning: true }, {}, null, undefined]) {
        assert.equal(retryWouldDuplicateOutput(response), false, JSON.stringify(response));
    }
});
check('the WAF branch checks it BEFORE scheduling a retry (wiring)', () => {
    const src = readSrc('chat.js');
    const start = src.indexOf('if (isWafRejectionResponse(response)) {');
    const block = src.slice(start, start + 1400);
    assert.ok(start > 0);
    assert.ok(block.indexOf('retryWouldDuplicateOutput(response)') > -1);
    assert.ok(block.indexOf('retryWouldDuplicateOutput(response)') < block.indexOf('shouldRetryWafRejection('));
});
check('retryOnFreshChat carries the same guard for every other branch (wiring)', () => {
    const src = readSrc('chat.js');
    const start = src.indexOf('const retryOnFreshChat = async () => {');
    assert.ok(start > 0);
    assert.ok(src.slice(start, start + 700).includes('retryWouldDuplicateOutput(response)'));
});

console.log('Stop reaches the browser fetch (#60):');
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
function fakePage(registry, { fail = false } = {}) {
    const calls = [];
    return {
        calls,
        async evaluate(fn, arg) {
            calls.push(arg);
            if (fail) throw new Error('Target closed');
            const previous = globalThis.window;
            globalThis.window = { __proxyAborts: registry };
            try { return await fn(arg); } finally { globalThis.window = previous; }
        }
    };
}
await checkAsync('abort aborts only the in-page controller with that id', async () => {
    const hits = [];
    const registry = { 'pf-1': { abort: () => hits.push('pf-1') }, 'pf-2': { abort: () => hits.push('pf-2') } };
    const page = fakePage(registry);
    const ac = new AbortController();
    forwardAbortToBrowserFetch(page, 'pf-1', ac.signal);
    await tick();
    assert.deepEqual(hits, []);
    ac.abort();
    await tick();
    assert.deepEqual(hits, ['pf-1']);
    assert.deepEqual(page.calls, ['pf-1']);
});
await checkAsync('an already-aborted signal fires immediately', async () => {
    let hit = 0;
    const ac = new AbortController();
    ac.abort();
    forwardAbortToBrowserFetch(fakePage({ x: { abort: () => hit++ } }), 'x', ac.signal);
    await tick();
    assert.equal(hit, 1);
});
await checkAsync('dispose() detaches: a later abort does nothing', async () => {
    let hit = 0;
    const page = fakePage({ x: { abort: () => hit++ } });
    const ac = new AbortController();
    const dispose = forwardAbortToBrowserFetch(page, 'x', ac.signal);
    dispose();
    ac.abort();
    await tick();
    assert.equal(hit, 0);
    assert.equal(page.calls.length, 0);
});
await checkAsync('a finished fetch (id already removed) and a dead page are harmless', async () => {
    const ac1 = new AbortController();
    forwardAbortToBrowserFetch(fakePage({}), 'gone', ac1.signal);
    ac1.abort();
    const ac2 = new AbortController();
    forwardAbortToBrowserFetch(fakePage({}, { fail: true }), 'x', ac2.signal);
    ac2.abort();
    await tick(); // an unhandled rejection would crash the process here
});
await checkAsync('missing page / id / signal is a no-op', async () => {
    const page = fakePage({});
    forwardAbortToBrowserFetch(page, null, new AbortController().signal)();
    forwardAbortToBrowserFetch(page, 'x', null)();
    forwardAbortToBrowserFetch(null, 'x', new AbortController().signal)();
    await tick();
    assert.equal(page.calls.length, 0);
});
await checkAsync('abortSignalPromise resolves on abort, never without a signal, and can be disposed', async () => {
    const ac = new AbortController();
    const p = abortSignalPromise(ac.signal);
    let fired = false;
    p.promise.then(() => { fired = true; });
    await tick();
    assert.equal(fired, false);
    ac.abort();
    await tick();
    assert.equal(fired, true);
    const none = abortSignalPromise(null);
    assert.equal(await Promise.race([none.promise.then(() => 'resolved'), new Promise(r => setTimeout(() => r('pending'), 20))]), 'pending');
    const done = abortSignalPromise((() => { const c = new AbortController(); c.abort(); return c.signal; })());
    assert.equal(await Promise.race([done.promise.then(() => 'resolved'), new Promise(r => setTimeout(() => r('pending'), 20))]), 'resolved');
});
check('the in-page fetch gets the signal, the registry is cleaned, and the race returns on Stop (wiring)', () => {
    const src = readSrc('chat.js');
    assert.ok(src.includes('signal: abortCtl.signal'));
    assert.ok(src.includes('delete window.__proxyAborts[data.abortId]'));
    assert.ok(src.includes("clientAbort.promise.then(() => ({ type: 'aborted' }))"));
    assert.ok(src.includes('forwardAbortToBrowserFetch(page, abortId, options.signal)'));
});

console.log('Stop / captcha notice while creating a chat:');
check('createChatV2 takes the caller options and every recursive retry passes them on (wiring)', () => {
    const src = readSrc('chat.js').replace(/\r\n/g, '\n');   // the checkout may be CRLF
    assert.ok(src.includes('authRetried = false, options = {}) {'));
    const start = src.indexOf('export async function createChatV2(');
    const body = src.slice(start, src.indexOf('\n}\n', start));
    const recursive = body.match(/return createChatV2\([^;]*\);/g) || [];
    assert.ok(recursive.length >= 6, `found ${recursive.length} recursive calls`);
    for (const call of recursive) assert.ok(call.endsWith('options);'), call);
    assert.ok(!/waitForCaptchaClear\(page\);/.test(body), 'an unbounded default captcha wait is still there');
    assert.equal((body.match(/waitForCreateChatCaptcha\(page, options\)/g) || []).length, 2);
    assert.ok((body.match(/options\.signal\?\.aborted/g) || []).length >= 6, 'a Stop guard went missing in createChatV2');
});
check('sendMessage hands Stop, the captcha notice and the wait length to chat creation and returns a plain abort (wiring)', () => {
    const src = readSrc('chat.js').replace(/\r\n/g, '\n');
    const at = src.indexOf("createChatV2(model, 'New chat', 0, chatType, tokenObj, false, false, {");
    assert.ok(at > 0, 'sendMessage no longer passes options to createChatV2');
    const call = src.slice(at, at + 800);
    assert.ok(call.includes('signal: options.signal'));
    assert.ok(call.includes("captchaNotify: typeof options.onCaptcha === 'function' ? options.onCaptcha : null"), 'the captcha notice must stay out-of-band (never onChunk)');
    assert.ok(call.includes('captchaWaitMs: captchaWaitMs(options)'));
    assert.ok(call.includes("if (newChatResult.aborted) return { error: 'Client disconnected', aborted: true, chatId };"));
});

console.log('API version prefix (/v1 /v2) is stripped from the path only:');
check('stripApiVersion drops /v1 /v2 segments and repeated slashes in the pathname', () => {
    assert.equal(stripApiVersion('/v1/chat/completions'), '/chat/completions');
    assert.equal(stripApiVersion('/v2/models'), '/models');
    assert.equal(stripApiVersion('/chat/completions'), '/chat/completions');
    assert.equal(stripApiVersion('//v1//chats//x'), '/chats/x');
    assert.equal(stripApiVersion('/v1'), '/');
    assert.equal(stripApiVersion('/v10/models'), '/v10/models');
});
check('the query string is data: a URL inside it keeps its /v2 segment and its double slash', () => {
    const cdn = '/download?url=https://cdn.qwenlm.ai/output/v2/t2i/x.png';
    assert.equal(stripApiVersion(cdn), cdn);
    assert.equal(stripApiVersion('/v1/download?url=https://a.example/v1/b'), '/download?url=https://a.example/v1/b');
    assert.equal(stripApiVersion('/v2/chats?x=/v1//y'), '/chats?x=/v1//y');
});
check('routes.js delegates to stripApiVersion instead of rewriting the whole req.url (wiring)', () => {
    const src = readSrc('routes.js');
    assert.ok(src.includes('req.url = stripApiVersion(req.url);'));
    // narrow tripwire: only the version-prefix rewrite is forbidden (any spelling), not every future req.url rewrite
    assert.ok(!/req\.url[^\n]*\/v\[12\]/.test(src), 'the inline /v1 /v2 req.url rewrite is back');
});

check('Stop reaches the create-chat POST inside the tab and stops every retry (wiring)', () => {
    const src = readSrc('chat.js').replace(/\r\n/g, '\n');
    const body = src.slice(src.indexOf('export async function createChatV2('));
    const guard = body.indexOf("if (options.signal?.aborted) return { error: 'Client disconnected', aborted: true };");
    assert.ok(guard > 0 && guard < body.indexOf('await ensureBrowserConnection()'), 'no abort guard before an attempt starts');
    const dispatchGuard = body.indexOf('// Stop can land during the awaits above');
    const forward = body.indexOf('disposeAbortFetch = forwardAbortToBrowserFetch(page, abortId, options.signal)');
    const tokenSync = body.indexOf('await syncTokenFromPage(page)');
    assert.ok(dispatchGuard > 0 && forward > dispatchGuard, 'an already-aborted signal must be caught before the POST is dispatched');
    assert.ok(tokenSync > 0 && tokenSync < dispatchGuard, 'the guard must come after the last await before dispatch (token sync included)');
    assert.ok(body.includes('window.__proxyAborts[data.abortId] = abortCtl') && body.includes('signal: abortCtl.signal'));
    assert.ok(body.includes('.finally(disposeAbortFetch)'));
    const afterPost = body.indexOf('options.signal?.aborted && !(result.success && result.data?.success)');
    assert.ok(afterPost > 0 && afterPost < body.indexOf('isWafRejectionResponse({ ...result'), 'the abort check must precede every retry branch');
    assert.ok(/\} catch \(error\) \{[\s\S]{0,200}?\/\/ Stop while the attempt was failing/.test(body), 'the catch/protocol-timeout retry must check Stop first');
});

check('POST /api/chats hands Stop and the non-stream captcha wait to createChatV2 (wiring)', () => {
    const src = readSrc('routes.js');
    const at = src.indexOf("router.post('/chats'");
    assert.ok(at > 0, 'the /chats route is gone');
    const body = src.slice(at, src.indexOf("router.get('/chat/completions'", at));
    assert.ok(body.includes('const signal = clientAbortSignal(res);'), 'Stop is not watched while creating a chat');
    assert.ok(body.includes('captchaWaitMs: CAPTCHA_WAIT_NONSTREAM_MS'), 'a non-stream endpoint must not wait 5 minutes');
    assert.ok(body.includes('if (result.aborted || signal.aborted)'));
    assert.ok(/CAPTCHA_WAIT_NONSTREAM_MS[^;]*\} from '\.\.\/config\.js'/.test(src));
});

const TOTAL = 6 + 8 + 1 + 3 + 3 + 7 + 2 + 3 + 1 + 1;
console.log(`\nchecks: ${checks}`);
console.log(checks === TOTAL ? 'PASS' : `FAIL (expected ${TOTAL} checks, got ${checks})`);
process.exit(checks === TOTAL ? 0 : 1);
