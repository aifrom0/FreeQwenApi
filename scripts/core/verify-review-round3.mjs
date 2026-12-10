// Offline checks for review round 3 (#6-#14). No browser, no network.
import './isolate-test-logs.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { SessionStore } from '../../src/api/sessionStore.js';

let checks = 0;
async function check(name, fn) {
    await fn();
    checks++;
    console.log(`  ok - ${name}`);
}
const src = (rel) => fs.readFileSync(new URL(`../../src/${rel}`, import.meta.url), 'utf8');

console.log('#6 non-stream cleaned content / #11 delete policy:');
{
    const { cleanedCompletionChoices, shouldDeleteChat } = await import('../../src/api/resilience.js');
    await check('#6 client gets the cleaned text, other choice fields survive', () => {
        const raw = { choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Sure.\n```tool_call\n{"name":"nope"}\n```', reasoning_content: 'r' } }] };
        const out = cleanedCompletionChoices(raw, 'Sure.', 'r');
        assert.equal(out[0].message.content, 'Sure.');
        assert.equal(out[0].message.reasoning_content, 'r');
        assert.equal(out[0].finish_reason, 'stop');
        assert.ok(raw.choices[0].message.content.includes('tool_call'), 'input not mutated');
        assert.equal(cleanedCompletionChoices({}, 'x')[0].message.content, 'x');
        assert.equal(cleanedCompletionChoices({ choices: [] }, 'x')[0].message.content, 'x');
    });
    await check('#6 routes.js builds the response from the cleaned content (wiring)', () => {
        assert.ok(/choices: cleanedCompletionChoices\(result, finalContent, finalReasoning\)/.test(src('api/routes.js')));
    });
    await check('#11 shouldDeleteChat follows off / failed / all', () => {
        const off = { autoDeleteAll: false, deleteFailed: false };
        const failedMode = { autoDeleteAll: false, deleteFailed: true };
        const all = { autoDeleteAll: true, deleteFailed: true };
        assert.equal(shouldDeleteChat({ ...off, failed: true }), false);
        assert.equal(shouldDeleteChat({ ...failedMode, failed: true }), true);
        assert.equal(shouldDeleteChat({ ...failedMode, failed: false }), false);
        assert.equal(shouldDeleteChat({ ...all, failed: false }), true);
    });
    await check('#11 the fresh-chat retry no longer deletes unconditionally (wiring)', () => {
        const s = src('api/chat.js');
        const at = s.indexOf('const retryOnFreshChat = async () => {');
        const block = s.slice(at, at + 2200);
        assert.ok(block.includes('shouldDeleteChat('));
        assert.equal(/if \(chatId && options\.chatCreatedHere\) deleteChatV2/.test(block), false);
        assert.ok(/shouldDeleteChat\(\{ autoDeleteAll: AUTO_DELETE_CHATS/.test(src('api/routes.js').replace(/AUTO_DELETE_CHATS, deleteFailed/, 'AUTO_DELETE_CHATS')) || src('api/routes.js').includes('shouldDeleteChat({ autoDeleteAll: AUTO_DELETE_CHATS'));
    });
}

console.log('#7 CDP init failure rollback:');
await check('a failed init after connect() is rolled back; the next ensureBrowserConnection() re-initialises', async () => {
    process.env.QWEN_CDP_URL = 'http://127.0.0.1:9';
    const { default: puppeteer } = await import('puppeteer-extra');
    const { ensureBrowserConnection, getBrowserContext, shutdownBrowser } = await import('../../src/browser/browser.js');
    const origConnect = puppeteer.connect;
    let connects = 0;
    const browsers = [];
    let newPageFails = true;
    const fakePage = () => ({
        setUserAgent: async () => {}, setViewport: async () => {}, setExtraHTTPHeaders: async () => {},
        evaluateOnNewDocument: async () => {}, goto: async () => {}, close: async () => {}
    });
    puppeteer.connect = async () => {
        connects++;
        const b = {
            connected: true, disconnected: false,
            isConnected() { return this.connected; },
            disconnect() { this.disconnected = true; this.connected = false; },
            pages: async () => [], on() {},
            newPage: async () => { if (newPageFails) throw new Error('newPage boom'); return fakePage(); }
        };
        browsers.push(b);
        return b;
    };
    try {
        assert.equal(await ensureBrowserConnection(), false);
        assert.equal(getBrowserContext(), null);
        assert.equal(browsers[0].disconnected, true, 'half-built connection released');
        newPageFails = false;
        assert.equal(await ensureBrowserConnection(), true, 'recovers on the next call');
        assert.equal(connects, 2, 'reconnected instead of trusting the dead instance');
        assert.ok(getBrowserContext());
        assert.equal(await ensureBrowserConnection(), true);
        assert.equal(connects, 2, 'a ready browser is not re-initialised');
        await shutdownBrowser();
    } finally {
        puppeteer.connect = origConnect;
        delete process.env.QWEN_CDP_URL;
    }
});

console.log('#8 Stop during STS / OSS upload, #9 unanswered turns:');
await check('#8 abort while the STS fetch is pending reaches the tab and releases it at once', async () => {
    process.env.QWEN_CDP_URL = 'http://127.0.0.1:9';
    const { default: puppeteer } = await import('puppeteer-extra');
    const { ensureBrowserConnection, shutdownBrowser } = await import('../../src/browser/browser.js');
    const { pagePool } = await import('../../src/api/chat.js');
    const { getStsToken, uploadFile } = await import('../../src/api/fileUpload.js');
    const origConnect = puppeteer.connect, origGet = pagePool.getPage, origRelease = pagePool.releasePage;
    let pendingResolve = null;
    const calls = [];
    const tab = {
        setUserAgent: async () => {}, setViewport: async () => {}, setExtraHTTPHeaders: async () => {},
        evaluateOnNewDocument: async () => {}, goto: async () => {}, close: async () => {},
        evaluate: async (fn, data) => {
            if (typeof data === 'string') {            // forwardAbortToBrowserFetch: abort by id
                calls.push(['abort', data]);
                pendingResolve?.({ success: false, error: 'AbortError: aborted' });
                return true;
            }
            calls.push(['work', Boolean(data.abortId)]);
            return new Promise((resolve) => { pendingResolve = resolve; });   // upstream never answers
        }
    };
    puppeteer.connect = async () => ({ isConnected: () => true, disconnect() {}, pages: async () => [], on() {}, newPage: async () => tab });
    let released = 0;
    pagePool.getPage = async () => tab;
    pagePool.releasePage = () => { released++; };
    try {
        assert.equal(await ensureBrowserConnection(), true);
        // already aborted: nothing is started at all
        const gone = AbortSignal.abort();
        await assert.rejects(getStsToken({ filename: 'a.png' }, { token: 't' }, { signal: gone }), { name: 'AbortError' });
        await assert.rejects(uploadFile('/nonexistent', {}, { signal: gone }), { name: 'AbortError' });
        assert.deepEqual(calls, []);
        // Stop while STS is pending
        const ctl = new AbortController();
        const run = getStsToken({ filename: 'a.png' }, { token: 't' }, { signal: ctl.signal });
        await new Promise(r => setTimeout(r, 30));
        const t0 = Date.now();
        ctl.abort();
        await assert.rejects(run, { name: 'AbortError' });
        assert.ok(Date.now() - t0 < 500, 'settled without waiting for upstream');
        assert.equal(calls[0][0], 'work');
        assert.equal(calls[0][1], true, 'the in-page fetch got an abort id');
        assert.equal(calls[1][0], 'abort');
        assert.equal(released, 1, 'tab released');
        // without a signal nothing changes: no abort id is registered
        calls.length = 0;
        const plain = getStsToken({ filename: 'a.png' }, { token: 't' });
        await new Promise(r => setTimeout(r, 20));
        assert.equal(calls[0][1], false);
        pendingResolve({ success: true, data: { success: true, data: { file_path: 'p' } } });
        assert.deepEqual(await plain, { file_path: 'p' });
    } finally {
        puppeteer.connect = origConnect; pagePool.getPage = origGet; pagePool.releasePage = origRelease;
        await shutdownBrowser();
        delete process.env.QWEN_CDP_URL;
    }
});
await check('#8 in-page code registers an abortable controller for STS and OSS (wiring)', () => {
    const s = src('api/fileUpload.js');
    assert.ok(s.includes('signal: abortCtl.signal'), 'STS fetch gets the signal');
    assert.ok(/Promise\.race\(\[client\.put\(/.test(s), 'OSS put is raced against the abort');
    assert.ok(s.includes('uploadFile(tempPath, stsData, { signal })'));
    assert.ok(s.includes('tokenObj, { signal })'));
});
await check('#9 a broken attachment in an earlier unanswered user message is reported, not dropped', async () => {
    const { prepareOpenAIImages, collectImageParts } = await import('../../src/api/fileUpload.js');
    const broken = () => ({ role: 'user', content: [{ type: 'text', text: 'here' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' } }] });
    const tok = { tokenObj: { id: 'acc', token: 't' } };
    const unanswered = [broken(), { role: 'user', content: 'analyse the image' }];
    const c = collectImageParts(unanswered);
    assert.equal(c.currentMessages.size, 2);
    assert.equal(c.answered, false);
    const r = await prepareOpenAIImages(unanswered, tok);
    assert.ok(r.error && /Attachment upload failed/.test(r.error), String(r.error));
    // answered earlier turn: still only a placeholder
    const answered = [broken(), { role: 'assistant', content: 'ok' }, { role: 'user', content: 'thanks, and now?' }];
    const r2 = await prepareOpenAIImages(answered, tok);
    assert.equal(r2.error, null);
    // tool loop: the user turn is answered by the assistant's tool call
    const loop = [broken(), { role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function', function: { name: 'f', arguments: '{}' } }] }, { role: 'tool', tool_call_id: '1', content: 'x' }];
    const r3 = await prepareOpenAIImages(loop, tok);
    assert.equal(r3.error, null);
});

console.log('#10, #12, #13, #14 media routes and history:');
await check('#14 media errors keep the upstream status and error type (429 stays 429)', async () => {
    const { mediaErrorBody } = await import('../../src/api/resilience.js');
    const q = mediaErrorBody({ error: 'Daily limit', status: 429, quotaLimited: true }, 'Image generation error via Qwen Chat');
    assert.equal(q.status, 429);
    assert.equal(q.body.type, 'rate_limit_error');
    assert.equal(q.body.quota_limited, true);
    assert.equal(q.body.error, 'Image generation error via Qwen Chat', 'legacy field kept');
    assert.equal(q.body.message, 'Daily limit');
    const plain = mediaErrorBody({ error: 'boom', task_id: 't1', details: { a: 1 } }, 'Video generation error via Qwen Chat');
    assert.equal(plain.status, 500);
    assert.equal(plain.body.type, 'server_error');
    assert.equal(plain.body.task_id, 't1');
    assert.deepEqual(plain.body.details, { a: 1 });
    assert.equal('status' in plain.body, false);
});
await check('#13 a refusal is never treated as an image URL', async () => {
    const { pickImageUrl } = await import('../../src/api/resilience.js');
    assert.equal(pickImageUrl(null, "sorry, I cannot generate this image"), null);
    assert.equal(pickImageUrl(null, 'Here you go: https://cdn.example.com/a.png'), null, 'prose around a URL is not a URL');
    assert.equal(pickImageUrl(null, ' https://cdn.example.com/a.png '), 'https://cdn.example.com/a.png');
    assert.equal(pickImageUrl('https://cdn.example.com/b.jpg', 'whatever'), 'https://cdn.example.com/b.jpg');
    assert.equal(pickImageUrl(null, 'data:image/png;base64,AAAA'), 'data:image/png;base64,AAAA');
    assert.equal(pickImageUrl(null, ''), null);
});
await check('#12 pollTaskStatus stops as soon as the client leaves (no 3s sleep, no further requests)', async () => {
    const { pollTaskStatus } = await import('../../src/api/chat.js');
    const calls = [];
    const page = { evaluate: async (fn, data) => {
        if (typeof data === 'string') { calls.push('abort'); return true; }
        calls.push('status');
        return { success: true, data: { task_status: 'running' } };
    } };
    // already aborted: not a single request
    assert.equal((await pollTaskStatus('t', page, 'tok', 5, 5000, { signal: AbortSignal.abort() })).aborted, true);
    assert.deepEqual(calls, []);
    // abort while sleeping between polls
    const ctl = new AbortController();
    const t0 = Date.now();
    const run = pollTaskStatus('t', page, 'tok', 5, 5000, { signal: ctl.signal });
    setTimeout(() => ctl.abort(), 50);
    const r = await run;
    assert.equal(r.aborted, true);
    assert.equal(r.status, 'aborted');
    assert.ok(Date.now() - t0 < 1000, 'woke up from the 5s interval');
    assert.equal(calls.filter(c => c === 'status').length, 1);
    // without a signal: unchanged behaviour (timeout after maxAttempts)
    const plain = await pollTaskStatus('t', page, 'tok', 2, 1);
    assert.equal(plain.status, 'timeout');
});
await check('#12/#13/#14/#10 routes wiring: signal reaches sendMessage and the poller, errors use the shared mapping, history is persisted', () => {
    const s = src('api/routes.js').replace(/\r/g, '');
    for (const route of ["router.post('/images/generations'", "router.post('/videos/generations'", "router.get('/tasks/status/:taskId'"]) {
        const at = s.indexOf(route);
        assert.ok(at > 0, route);
        const body = s.slice(at, at + 5200);
        assert.ok(body.includes('const signal = clientAbortSignal(res);'), `${route}: disconnect handler`);
        assert.ok(body.includes('res.end()'), `${route}: stops answering a closed connection`);
    }
    assert.ok(/'t2i',[\s\S]{0,260}\{ signal \}/.test(s), 'image sendMessage receives { signal }');
    assert.ok(/'t2v',[\s\S]{0,260}\{ signal \}/.test(s), 'video sendMessage receives { signal }');
    assert.ok(s.includes('pollQwenTaskStatus(taskId, wait, { signal })'));
    assert.equal(/res\.status\(500\)\.json\(\{ error: 'Image generation error via Qwen Chat'/.test(s), false);
    assert.equal(/res\.status\(500\)\.json\(\{ error: 'Video generation error via Qwen Chat'/.test(s), false);
    assert.ok(s.includes("mediaErrorBody(result, 'Image generation error via Qwen Chat')"));
    assert.ok(s.includes("mediaErrorBody(result, 'Video generation error via Qwen Chat')"));
    assert.equal(/\|\| result\.choices\?\.\[0\]\?\.message\?\.content \|\| null;/.test(s), false, 'no raw content as URL');
    const post = s.slice(s.indexOf("router.post('/chats/:chatId/history'"), s.indexOf("router.get('/chats/:chatId/history'"));
    assert.ok(post.includes('saveHistory(chatId'));
    assert.equal(post.includes('For now just confirm'), false);
    const get = s.slice(s.indexOf("router.get('/chats/:chatId/history'"), s.indexOf("router.get('/chats/:chatId/history'") + 1200);
    assert.ok(get.includes('loadHistory(chatId)'));
});
await check('#10 what the history endpoint stores is what it returns (chatHistory round-trip)', async () => {
    const { saveHistory, loadHistory } = await import('../../src/api/chatHistory.js');
    const id = `t-${Date.now()}`;
    const messages = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }];
    assert.equal(saveHistory(id, { ...loadHistory(id), messages }), true);
    assert.deepEqual(loadHistory(id).messages, messages);
    assert.equal(saveHistory('../evil', { messages }), false, 'a bad id is refused (the route answers 400 before this)');
    const { default: nodeFs } = await import('node:fs');
    const { deleteChat } = await import('../../src/api/chatHistory.js');
    deleteChat(id);
    assert.equal(nodeFs.existsSync(new URL(`../../session/history/${id}.json`, import.meta.url)), false);
});

console.log('Review round 4:');
await check('#1 a hung tab no longer blocks the token read of healthy tabs', async () => {
    const { readTokenFromQwenTab } = await import('../../src/api/chat.js');
    const mkPage = (url, evaluate) => ({ url: () => url, isClosed: () => false, evaluate });
    const hung = mkPage('https://chat.qwen.ai/c/stuck', () => new Promise(() => {}));           // request pending forever
    const healthy = mkPage('https://chat.qwen.ai/', async () => 'good-token');
    const broken = mkPage('https://chat.qwen.ai/c/dead', async () => { throw new Error('Target closed'); });
    const ctx = { browser: () => ({ pages: async () => [hung, broken, healthy] }) };
    const t0 = Date.now();
    assert.equal(await readTokenFromQwenTab(ctx, { timeoutMs: 120 }), 'good-token');
    assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0}ms`);
    // the preferred (conversation) tab still wins when it answers
    const pref = mkPage('https://chat.qwen.ai/c/live', async () => 'preferred-token');
    const ctx2 = { browser: () => ({ pages: async () => [healthy, pref] }) };
    assert.equal(await readTokenFromQwenTab(ctx2, { timeoutMs: 120 }), 'preferred-token');
    // nothing answers: null, bounded
    const ctx3 = { browser: () => ({ pages: async () => [hung] }) };
    const t1 = Date.now();
    assert.equal(await readTokenFromQwenTab(ctx3, { timeoutMs: 100 }), null);
    assert.ok(Date.now() - t1 < 1000);
});

await check('#2 an answer cut at the token limit stays finish_reason "length" (Node SSE parser, helpers, routes wiring)', async () => {
    const { executeApiRequestWithNodeStreaming } = await import('../../src/api/chat.js');
    const { normalizeFinishReason, finishReasonFor } = await import('../../src/api/resilience.js');
    const sse = (finish) => [
        'data: {"choices":[{"delta":{"role":"assistant","content":"def f():\\n    return","phase":"answer","status":"typing"}}],"response_id":"r1"}', '',
        `data: {"choices":[{"delta":{"content":"","role":"assistant","status":"finished","phase":"answer"}${finish ? `,"finish_reason":"${finish}"` : ''}}],"response_id":"r1"}`, '',
        'data: [DONE]', ''
    ].join('\n');
    const run = async (finish) => {
        const orig = globalThis.fetch;
        globalThis.fetch = async () => new Response(sse(finish), { status: 200, headers: { 'content-type': 'text/event-stream' } });
        try { return await executeApiRequestWithNodeStreaming('https://chat.qwen.ai/api/v2/chat/completions?chat_id=c', { model: 'm', stream: true, messages: [] }, 't', () => {}); }
        finally { globalThis.fetch = orig; }
    };
    assert.equal((await run('length')).data.choices[0].finish_reason, 'length');
    assert.equal((await run('stop')).data.choices[0].finish_reason, 'stop');
    assert.equal((await run(null)).data.choices[0].finish_reason, 'stop');
    assert.equal(normalizeFinishReason('max_tokens'), 'length');
    assert.equal(normalizeFinishReason('tool_calls'), 'stop');
    assert.equal(finishReasonFor({ choices: [{ finish_reason: 'length' }] }), 'length');
    assert.equal(finishReasonFor({}), 'stop');
    const routes = src('api/routes.js');
    assert.equal((routes.match(/finish_reason: finishReasonFor\(result\)/g) || []).length, 3, 'the three streaming completions');
    const chat = src('api/chat.js');
    assert.ok(chat.includes("finish_reason: normalizeFinishReason(phaseState.finishReason)"));
    assert.ok(chat.includes("phaseState.finishReason === 'length'"), 'in-tab path');
    assert.equal(/finish_reason: 'stop'\r?\n\s*\}\],\r?\n\s*usage: usage/.test(chat), false, 'no hard-coded stop left in result builders');
    // non-stream: the cleaned choices keep it
    const { cleanedCompletionChoices } = await import('../../src/api/resilience.js');
    assert.equal(cleanedCompletionChoices({ choices: [{ finish_reason: 'length', message: { content: 'x' } }] }, 'x')[0].finish_reason, 'length');
});

await check('#3 a native tool call without a required parameter is dropped and nudges; nothing after it runs', async () => {
    const { finalizeParsedToolCalls, shouldRetryToolCall, toolRequiredParams } = await import('../../src/api/toolCalls.js');
    const tools = [
        { type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: { path: {}, content: {} }, required: ['path', 'content'] } } },
        { type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { command: {} }, required: ['command'] } } }
    ];
    const required = toolRequiredParams(tools);
    const allowed = new Set(['write_file', 'bash']);
    const native = (name, args) => ({ id: `c_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) }, index: 0 });
    const broken = finalizeParsedToolCalls({ content: '', nativeCalls: [native('write_file', { path: 'deploy.sh' }), native('bash', { command: 'sh deploy.sh' })], allowedToolNames: allowed, requiredToolParams: required });
    assert.deepEqual(broken.merged, []);
    assert.deepEqual(broken.textDropped, ['missing required parameter: write_file.content']);
    assert.equal(shouldRetryToolCall({ merged: broken.merged, dropped: broken.textDropped }), true, 'the model is nudged');
    const ok = finalizeParsedToolCalls({ content: '', nativeCalls: [native('write_file', { path: 'a', content: '' }), native('bash', { command: 'ls' })], allowedToolNames: allowed, requiredToolParams: required });
    assert.equal(ok.merged.length, 2, 'an empty string is a value');
    assert.deepEqual(ok.dropped, []);
    // first call valid, second broken: the valid prefix survives, the rest is cut
    const partial = finalizeParsedToolCalls({ content: '', nativeCalls: [native('bash', { command: 'ls' }), native('write_file', { path: 'x' }), native('bash', { command: 'rm x' })], allowedToolNames: allowed, requiredToolParams: required });
    assert.deepEqual(partial.merged.map(c => c.function.name), ['bash']);
    assert.equal(partial.textDropped.length, 1);
});

await check('#4 a model switch does not hide an edited history (the old chat still holds PRODUCTION)', () => {
    const store = new SessionStore();
    const S = { role: 'system', content: 'S' };
    const q = (t) => ({ role: 'user', content: t });
    const a = (t) => ({ role: 'assistant', content: t });
    const p1 = store.plan({ messages: [S, q('deploy?')], clientKey: 'ck', model: 'qwen-a' });
    store.commit(p1, { chatId: 'chat-m', responseId: 'R1', assistantContent: 'Deploy to PRODUCTION', model: 'qwen-a' });
    const ids = { explicitChatId: 'chat-m', explicitParentId: 'R1', clientKey: 'ck' };
    const edited = [S, q('deploy?'), a('Deploy to STAGING'), q('ok, and then?')];
    const same = [S, q('deploy?'), a('Deploy to PRODUCTION'), q('ok, and then?')];
    // same model: caught (unchanged behaviour)
    assert.equal(store.plan({ messages: edited, ...ids, model: 'qwen-a' }).reason, 'assistant_edited');
    // other model: used to trust the ids and send only the last question
    const sw = store.plan({ messages: edited, ...ids, model: 'qwen-b' });
    assert.equal(sw.kind, 'new');
    assert.equal(sw.reason, 'assistant_edited');
    assert.equal(sw.parentId, null);
    assert.equal(sw.diag.otherContext, true);
    // user message edited + model switch
    const userEdit = store.plan({ messages: [S, q('deploy to prod?'), a('Deploy to PRODUCTION'), q('and then?')], ...ids, model: 'qwen-b' });
    assert.equal(userEdit.kind, 'new');
    assert.equal(userEdit.reason, 'explicit_history_diverged');
    // unchanged history + model switch: the client's ids are still trusted (nothing to rebuild)
    const keep = store.plan({ messages: same, ...ids, model: 'qwen-b' });
    assert.equal(keep.kind, 'continue');
    assert.equal(keep.parentId, 'R1');
    assert.equal(keep.session, null, 'a session of another model is not continued, only consulted');
});

await check('#5 a completion with no text and no tool call is a failed attempt, not a blank assistant message', async () => {
    const { isEmptyAnswer } = await import('../../src/api/resilience.js');
    const mk = (content, extra = {}) => ({ choices: [{ message: { role: 'assistant', content } }], ...extra });
    assert.equal(isEmptyAnswer(mk('')), true);
    assert.equal(isEmptyAnswer(mk('  \n ')), true);
    assert.equal(isEmptyAnswer(mk('', { native_tool_calls: [] })), true);
    assert.equal(isEmptyAnswer(mk('', { tool_calls_normalized: [] })), true);
    assert.equal(isEmptyAnswer(mk('hi')), false);
    assert.equal(isEmptyAnswer(mk('', { native_tool_calls: [{ id: '1' }] })), false);
    assert.equal(isEmptyAnswer(mk('', { tool_calls_normalized: [{ id: '1' }] })), false);
    assert.equal(isEmptyAnswer(null), false);
    const chat = src('api/chat.js');
    assert.ok(/chatType === 't2t' && isEmptyAnswer\(response\.data\)/.test(chat), 'checked after the tool nudge, text chats only');
    const h = chat.slice(chat.indexOf('if (response.emptyResponse) {'));
    assert.ok(h.includes('retryOnFreshChat()'), 'one retry on a fresh chat');
    assert.ok(/status: 502, emptyResponse: true/.test(h.slice(0, 600)), 'then a real error');
});

console.log(`\nchecks: ${checks}`);
console.log('PASS');
