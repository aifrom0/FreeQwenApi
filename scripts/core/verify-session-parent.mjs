// Offline verification for responseId-as-parentId session continuation,
// delta prompt building, checkpoint forking, fallback-to-new-chat invariants,
// stale chat/parent detection, and SSE response.created parsing.
import './isolate-test-logs.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import {
    SessionStore,
    canonMessage,
    hashMessages,
    fpMessage,
    ctxHash,
    commonPrefix,
    turnChatOwnership,
    looseText
} from '../../src/api/sessionStore.js';
import { buildContinuationDeltaPrompt, splitQwenToolPrompt } from '../../src/api/toolCalls.js';
import { isStaleChatOrParentError, isWeakStaleChatSignal } from '../../src/api/resilience.js';
import { executeApiRequestWithNodeStreaming } from '../../src/api/chat.js';

let checks = 0;
function check(name, fn) {
    fn();
    checks++;
    console.log(`  ok - ${name}`);
}
async function checkAsync(name, fn) {
    await fn();
    checks++;
    console.log(`  ok - ${name}`);
}

const TOOLS = [
    {
        type: 'function',
        function: {
            name: 'read_file',
            description: 'Read a file',
            parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
        }
    }
];

console.log('\nSessionStore: responseId -> parentId lifecycle:');

check('turn 1 plans new chat; missing responseId refuses commit so turn 2 also starts new chat', () => {
    const store = new SessionStore();
    const msgs1 = [{ role: 'system', content: 'Sys' }, { role: 'user', content: 'Hi' }];
    const p1 = store.plan({ messages: msgs1, clientKey: 'c1' });
    assert.equal(p1.kind, 'new');
    assert.equal(p1.chatId, null);
    assert.equal(p1.parentId, null);

    const cMissing = store.commit(p1, { chatId: 'qwen-chat-1', responseId: '' });
    assert.equal(cMissing.committed, false);
    assert.equal(store.pool.size, 0);

    const msgs2 = [...msgs1, { role: 'assistant', content: 'Hello' }, { role: 'user', content: 'Next' }];
    const p2 = store.plan({ messages: msgs2, clientKey: 'c1' });
    assert.equal(p2.kind, 'new');
    assert.equal(p2.chatId, null);
    assert.equal(p2.parentId, null);
});

check('multi-turn continuation uses previous responseId as parentId and slices only delta', () => {
    const store = new SessionStore();
    const msgs1 = [{ role: 'system', content: 'Sys' }, { role: 'user', content: 'Turn 1 question' }];
    const p1 = store.plan({ messages: msgs1, clientKey: 'c1' });
    assert.equal(p1.kind, 'new');

    const c1 = store.commit(p1, {
        chatId: '49a5a09b-4b0f-4288-affa-b2cc75253f4d',
        responseId: 'e0058d8f-6328-4bc7-94b9-ac59754cc079',
        assistantContent: 'Chào anh yêu!'
    });
    assert.equal(c1.committed, true);

    const msgs2 = [
        ...msgs1,
        { role: 'assistant', content: 'Chào anh yêu!' },
        { role: 'user', content: 'Turn 2 question' }
    ];
    const p2 = store.plan({ messages: msgs2, clientKey: 'c1' });
    assert.equal(p2.kind, 'continue');
    assert.equal(p2.chatId, '49a5a09b-4b0f-4288-affa-b2cc75253f4d');
    assert.equal(p2.parentId, 'e0058d8f-6328-4bc7-94b9-ac59754cc079');
    assert.equal(p2.baseN, 3);

    const delta2 = buildContinuationDeltaPrompt(msgs2, p2.baseN);
    assert.equal(delta2.messageContent, 'Turn 2 question');
    assert.ok(!delta2.messageContent.includes('Turn 1 question'));
    assert.ok(!delta2.messageContent.includes('Chào anh yêu!'));
});

check('tool-calling loop continues with responseId as parentId and formats only tool delta', () => {
    const store = new SessionStore();
    const msgs1 = [{ role: 'system', content: 'Be precise.' }, { role: 'user', content: 'Read index.js' }];
    const p1 = store.plan({ messages: msgs1, tools: TOOLS, clientKey: 'c1' });
    assert.equal(p1.kind, 'new');

    const tc = [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"index.js"}' } }];
    store.commit(p1, {
        chatId: 'chat-tool-1',
        responseId: 'resp-tool-1',
        assistantContent: '',
        toolCalls: tc
    });

    const msgs2 = [
        ...msgs1,
        { role: 'assistant', content: null, tool_calls: tc },
        { role: 'tool', tool_call_id: 'call_1', name: 'read_file', content: 'const PORT = 3264;' }
    ];
    const p2 = store.plan({ messages: msgs2, tools: TOOLS, clientKey: 'c1' });
    assert.equal(p2.kind, 'continue');
    assert.equal(p2.chatId, 'chat-tool-1');
    assert.equal(p2.parentId, 'resp-tool-1');
    assert.equal(p2.baseN, 3);

    const delta = buildContinuationDeltaPrompt(msgs2, p2.baseN, { tools: TOOLS });
    assert.equal(delta.isToolContinuation, true);
    assert.ok(delta.messageContent.includes('=== RESULT tool=read_file id=call_1 ==='));
    assert.ok(delta.messageContent.includes('const PORT = 3264;'));
    assert.ok(delta.messageContent.includes('[Current task]'));
    assert.ok(delta.messageContent.includes('Read index.js'));
    assert.ok(!delta.messageContent.includes('```tool_call'));

    // Static system_message stays identical without repeating conversation turns.
    const sysOnly = splitQwenToolPrompt(msgs2.filter(m => m.role === 'system'), TOOLS, 'auto');
    assert.ok(sysOnly.systemMessage.includes('Be precise.'));
    assert.ok(sysOnly.systemMessage.includes('# Tool Use'));
    assert.equal(sysOnly.messageContent, '');
});

check('rewind / edit earlier turn forks from checkpoint parentId when available, else starts new chat', () => {
    const store = new SessionStore();
    const m1 = [{ role: 'user', content: 'Q1' }];
    const p1 = store.plan({ messages: m1, clientKey: 'c1' });
    store.commit(p1, { chatId: 'chat-f', responseId: 'r1', assistantContent: 'A1' });

    const m2 = [...m1, { role: 'assistant', content: 'A1' }, { role: 'user', content: 'Q2' }];
    const p2 = store.plan({ messages: m2, clientKey: 'c1' });
    store.commit(p2, { chatId: 'chat-f', responseId: 'r2', assistantContent: 'A2' });

    const m3 = [...m2, { role: 'assistant', content: 'A2' }, { role: 'user', content: 'Q3' }];
    const p3 = store.plan({ messages: m3, clientKey: 'c1' });
    store.commit(p3, { chatId: 'chat-f', responseId: 'r3', assistantContent: 'A3' });

    // Edit Q2 -> matches [Q1, A1] (lcp=2), checkpoint at n=2 has parent='r1'.
    const editedQ2 = [{ role: 'user', content: 'Q1' }, { role: 'assistant', content: 'A1' }, { role: 'user', content: 'Q2 edited' }];
    const pFork = store.plan({ messages: editedQ2, clientKey: 'c1' });
    assert.equal(pFork.kind, 'fork');
    assert.equal(pFork.chatId, 'chat-f');
    assert.equal(pFork.parentId, 'r1');
    assert.equal(pFork.baseN, 2);
    assert.equal(buildContinuationDeltaPrompt(editedQ2, pFork.baseN).messageContent, 'Q2 edited');

    // Edit Q1 -> lcp=0, no valid checkpoint responseId -> must start a new chat.
    const editedQ1 = [{ role: 'user', content: 'Q1 edited' }];
    const pNew = store.plan({ messages: editedQ1, clientKey: 'c1' });
    assert.equal(pNew.kind, 'new');
    assert.equal(pNew.chatId, null);
    assert.equal(pNew.parentId, null);
});

check('changing tools, earlier attachment, forceNewChat, or isMeta starts a new chat', () => {
    const store = new SessionStore();
    const m1 = [{ role: 'user', content: [{ type: 'text', text: 'See' }, { type: 'image_url', image_url: { url: 'https://x/a.png' } }] }];
    const p1 = store.plan({ messages: m1, tools: TOOLS, clientKey: 'c1' });
    store.commit(p1, { chatId: 'chat-x', responseId: 'rx1', assistantContent: 'Saw A' });

    // 1) Tools changed
    const m2 = [...m1, { role: 'assistant', content: 'Saw A' }, { role: 'user', content: 'Next' }];
    assert.equal(store.plan({ messages: m2, tools: null, clientKey: 'c1' }).kind, 'new');

    // 2) Earlier image replaced
    const m2DiffImg = [
        { role: 'user', content: [{ type: 'text', text: 'See' }, { type: 'image_url', image_url: { url: 'https://x/b.png' } }] },
        { role: 'assistant', content: 'Saw A' },
        { role: 'user', content: 'Next' }
    ];
    assert.equal(store.plan({ messages: m2DiffImg, tools: TOOLS, clientKey: 'c1' }).kind, 'new');

    // 3) forceNewChat / isMeta
    assert.equal(store.plan({ messages: m2, tools: TOOLS, clientKey: 'c1', forceNewChat: true }).kind, 'new');
    assert.equal(store.plan({ messages: m2, tools: TOOLS, clientKey: 'c1', isMeta: true }).kind, 'new');
});

check('explicit responseId / chatId resolution and fallback to new chat when responseId missing', () => {
    const store = new SessionStore();
    store.recordResponseId('resp-known', 'chat-known');

    // 1) Explicit response_id without chat_id -> resolves chat-known
    const pByResp = store.plan({
        messages: [
            { role: 'user', content: 'Hi' },
            { role: 'assistant', content: 'Hello' },
            { role: 'user', content: 'Follow up' }
        ],
        explicitParentId: 'resp-known'
    });
    assert.equal(pByResp.kind, 'continue');
    assert.equal(pByResp.chatId, 'chat-known');
    assert.equal(pByResp.parentId, 'resp-known');
    assert.equal(pByResp.baseN, 2);

    // 2) Unknown response_id without chat_id -> cannot determine -> new chat
    const pUnknownResp = store.plan({
        messages: [{ role: 'user', content: 'Hi' }],
        explicitParentId: 'resp-missing'
    });
    assert.equal(pUnknownResp.kind, 'new');
    assert.equal(pUnknownResp.chatId, null);
    assert.equal(pUnknownResp.parentId, null);

    // 3) Explicit chat_id without parentId when prior turns exist and no session -> new chat
    const pMissingParent = store.plan({
        messages: [
            { role: 'user', content: 'Hi' },
            { role: 'assistant', content: 'Hello' },
            { role: 'user', content: 'Follow up' }
        ],
        explicitChatId: 'some-old-chat-uuid'
    });
    assert.equal(pMissingParent.kind, 'new');
    assert.equal(pMissingParent.chatId, null);
    assert.equal(pMissingParent.parentId, null);

    // 4) Precreated empty chat via POST /api/chats on turn 1 (no prior turns) keeps explicitChatId
    const pPrecreated = store.plan({
        messages: [{ role: 'user', content: 'First msg' }],
        explicitChatId: 'precreated-uuid'
    });
    assert.equal(pPrecreated.kind, 'new');
    assert.equal(pPrecreated.chatId, 'precreated-uuid');
    assert.equal(pPrecreated.precreatedChat, true);
});

check('concurrent inFlight lock, failure cleanup, and fresh-chat switch reset checkpoints', () => {
    const evicted = [];
    const store = new SessionStore({ onEvict: (s, r) => evicted.push([s.chatId, r]) });

    const m1 = [{ role: 'user', content: 'Hello' }];
    const p1 = store.plan({ messages: m1, clientKey: 'c1' });
    store.commit(p1, { chatId: 'chat-1', responseId: 'r1', assistantContent: 'Hi', proxyCreated: true });

    const m2 = [...m1, { role: 'assistant', content: 'Hi' }, { role: 'user', content: 'Next' }];
    const p2 = store.plan({ messages: m2, clientKey: 'c1' });
    assert.equal(p2.kind, 'continue');
    store.beginTurn(p2);

    // While p2 is inFlight, a parallel request does not collide on chat-1.
    const pConcurrent = store.plan({ messages: m2, clientKey: 'c1' });
    assert.equal(pConcurrent.kind, 'new');

    // Aborting before sending keeps session intact.
    store.fail(p2, 'client_aborted', { sentToQwen: false });
    assert.equal(store.plan({ messages: m2, clientKey: 'c1' }).kind, 'continue');

    // Fresh-chat retry switching from chat-1 to chat-2 drops chat-1 and resets checkpoints.
    const p2b = store.plan({ messages: m2, clientKey: 'c1' });
    const cSwitch = store.commit(p2b, { chatId: 'chat-2', responseId: 'r2-new', assistantContent: 'Reply 2', proxyCreated: true });
    assert.equal(cSwitch.session.chatId, 'chat-2');
    assert.equal(cSwitch.session.checkpoints.length, 0);
    assert.ok(evicted.some(([cid, r]) => cid === 'chat-1' && r === 'switched_to_fresh_chat'));
});

check('disambiguates two concurrent unscoped sessions by assistant content fingerprint', () => {
    const store = new SessionStore();
    const pA = store.plan({ messages: [{ role: 'user', content: 'Help' }], clientKey: 'c1' });
    store.commit(pA, { chatId: 'chat-A', responseId: 'rA', assistantContent: 'Answer A' });

    const pB = store.plan({ messages: [{ role: 'user', content: 'Help' }], clientKey: 'c1' });
    store.commit(pB, { chatId: 'chat-B', responseId: 'rB', assistantContent: 'Answer B' });

    const contA = store.plan({
        messages: [
            { role: 'user', content: 'Help' },
            { role: 'assistant', content: 'Answer A' },
            { role: 'user', content: 'More A' }
        ],
        clientKey: 'c1'
    });
    assert.equal(contA.kind, 'continue');
    assert.equal(contA.chatId, 'chat-A');
    assert.equal(contA.parentId, 'rA');
});

check('isStaleChatOrParentError detects deleted chat / missing parent but ignores model_not_found/401/429', () => {
    assert.equal(isStaleChatOrParentError({ error: 'The chat does not exist' }), true);
    assert.equal(isStaleChatOrParentError({ errorBody: '{"data":{"code":"chat_not_exist"}}' }), true);
    assert.equal(isStaleChatOrParentError({ status: 404, error: 'Not Found' }), true);
    assert.equal(isStaleChatOrParentError({ status: 404, error: 'Model not found' }), false);
    assert.equal(isStaleChatOrParentError({ status: 401, error: 'chat not found' }), false);
    assert.equal(isStaleChatOrParentError({ status: 429, quotaLimited: true, error: 'chat not found' }), false);
});

await checkAsync('Node SSE parser extracts chat_id and response_id from response.created + delta chunks', async () => {
    const sseTrace = [
        'data: {"response.created":{"chat_id": "49a5a09b-4b0f-4288-affa-b2cc75253f4d", "parent_id": "f48ef87d-87b6-40ca-9567-279026b20624", "response_id":"e0058d8f-6328-4bc7-94b9-ac59754cc079", "response_index": "0"}}',
        '',
        'data: {"choices": [{"delta": {"role": "assistant", "content": "Ch", "phase": "answer", "status": "typing"}}], "response_id": "e0058d8f-6328-4bc7-94b9-ac59754cc079"}',
        '',
        'data: {"choices": [{"delta": {"role": "assistant", "content": "ào anh yêu!", "phase": "answer", "status": "typing"}}], "response_id": "e0058d8f-6328-4bc7-94b9-ac59754cc079"}',
        '',
        'data: {"choices": [{"delta": {"content": "", "role": "assistant", "status": "finished", "phase": "answer"}}], "response_id": "e0058d8f-6328-4bc7-94b9-ac59754cc079"}',
        '',
        'data: [DONE]',
        ''
    ].join('\n');

    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(sseTrace, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' }
    });
    try {
        const res = await executeApiRequestWithNodeStreaming(
            'https://chat.qwen.ai/api/v2/chat/completions?chat_id=49a5a09b-4b0f-4288-affa-b2cc75253f4d',
            { model: 'qwen3.7-plus', stream: true, messages: [] },
            'fake-token',
            () => {}
        );
        assert.equal(res.success, true);
        assert.equal(res.data.response_id, 'e0058d8f-6328-4bc7-94b9-ac59754cc079');
        assert.equal(res.data.chatId, '49a5a09b-4b0f-4288-affa-b2cc75253f4d');
        assert.equal(res.data.choices[0].message.content, 'Chào anh yêu!');
    } finally {
        globalThis.fetch = origFetch;
    }
});

check('routes.js & chat.js wiring connects sessionStore, delta prompt, and stale-chat fallback', () => {
    const routesSrc = fs.readFileSync(new URL('../../src/api/routes.js', import.meta.url), 'utf8');
    const chatSrc = fs.readFileSync(new URL('../../src/api/chat.js', import.meta.url), 'utf8');
    assert.ok(routesSrc.includes('sessionStore.plan('));
    assert.ok(routesSrc.includes('buildContinuationDeltaPrompt('));
    assert.ok(routesSrc.includes('sessionStore.commit('));
    assert.ok(routesSrc.includes('sessionStore.fail('));
    assert.ok(chatSrc.includes('isStaleChatOrParentError('));
    assert.ok(chatSrc.includes('response.data.parentId = response.data.response_id || null;'));
});

// ---------------------------------------------------------------------------------
// Review findings (qwen_findings_patch.py)
// ---------------------------------------------------------------------------------
console.log('\nReview findings:');

const mkPlanCommit = (store, { messages, convId = '', clientKey = 'ck', chatId, responseId, assistant = 'ok', ...rest }) => {
    const plan = store.plan({ messages, clientKey, convId, ...rest });
    if (plan.kind === 'continue' || plan.kind === 'fork') store.beginTurn(plan);
    return { plan, commit: (extra = {}) => store.commit(plan, { chatId, responseId, assistantContent: assistant, proxyCreated: true, ...extra }) };
};

check('#3 _put never evicts an inFlight session and commit-updates do not dedupe siblings', () => {
    const evicted = [];
    const store = new SessionStore({ onEvict: (s, why) => evicted.push([s.chatId, why]) });
    const m1 = [{ role: 'system', content: 'S' }, { role: 'user', content: 'q1' }];
    // conversation c1: session A on chat X
    const a1 = mkPlanCommit(store, { messages: m1, convId: 'c1', chatId: 'X', responseId: 'rX1' });
    a1.commit();
    const m2 = [...m1, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'q2' }];
    // turn A2 starts on X (inFlight)...
    const a2 = mkPlanCommit(store, { messages: m2, convId: 'c1', chatId: 'X', responseId: 'rX2' });
    assert.equal(a2.plan.kind, 'continue');
    assert.equal(a2.plan.session.inFlight, true);
    // ...while a concurrent request B of the same conversation (X is busy) starts a new chat Y and finishes first.
    const b = mkPlanCommit(store, { messages: m2, convId: 'c1', chatId: 'Y', responseId: 'rY1' });
    assert.equal(b.plan.kind, 'new');
    b.commit();
    assert.deepEqual(evicted, [], 'B committing must not evict the running session A (chat X)');
    // A commits afterwards: it updates its own pool entry and must not evict B's chat Y.
    const ca = a2.commit();
    assert.equal(ca.committed, true);
    assert.equal(ca.session.chatId, 'X');
    assert.deepEqual(evicted, [], 'A committing must not evict B (chat Y)');
    assert.equal(store.pool.size, 2);
});

check('max_sessions evicts one-shot (turns<=1) sessions first and never the inFlight or the new one', () => {
    const evicted = [];
    const store = new SessionStore({ maxSessions: 3, onEvict: (s, why) => evicted.push([s.chatId, why]) });
    const long = [{ role: 'user', content: 'real conversation' }];
    const l1 = mkPlanCommit(store, { messages: long, clientKey: 'k1', chatId: 'REAL', responseId: 'r1' });
    l1.commit();
    const long2 = [...long, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'again' }];
    mkPlanCommit(store, { messages: long2, clientKey: 'k1', chatId: 'REAL', responseId: 'r2' }).commit(); // turns = 2
    for (const [i, id] of ['T1', 'T2', 'T3'].entries()) {
        mkPlanCommit(store, { messages: [{ role: 'user', content: `title ${i}` }], clientKey: `t${i}`, chatId: id, responseId: `rt${i}` }).commit();
    }
    // pool had REAL + T1 + T2, T3 pushed T1 out (oldest one-shot), the real conversation survived
    assert.deepEqual(evicted.map(e => e[0]), ['T1']);
    assert.ok([...store.pool.values()].some(s => s.chatId === 'REAL'));
});

check('maxTurns rotation releases the spent session; 0 means unlimited', () => {
    const evicted = [];
    const store = new SessionStore({ maxTurns: 2, onEvict: (s, why) => evicted.push([s.chatId, why]) });
    let msgs = [{ role: 'user', content: 'q1' }];
    mkPlanCommit(store, { messages: msgs, chatId: 'X', responseId: 'r1' }).commit();
    msgs = [...msgs, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'q2' }];
    mkPlanCommit(store, { messages: msgs, chatId: 'X', responseId: 'r2' }).commit(); // turns = 2 = maxTurns
    store.prune();
    assert.deepEqual(evicted, [['X', 'max_turns']]);

    const unlimited = new SessionStore({ maxTurns: 0, maxSessions: 0, idleTtlMs: 0 });
    assert.equal(unlimited.maxTurns, 0);
    assert.equal(unlimited.maxSessions, 0);
    assert.equal(unlimited.idleTtlMs, 0);
});

check('forgetChat purges response mappings + idle sessions; drain releases all sessions', () => {
    const evicted = [];
    const store = new SessionStore({ onEvict: (s, why) => evicted.push([s.chatId, why]) });
    mkPlanCommit(store, { messages: [{ role: 'user', content: 'a' }], clientKey: 'a', chatId: 'A', responseId: 'rA' }).commit();
    mkPlanCommit(store, { messages: [{ role: 'user', content: 'b' }], clientKey: 'b', chatId: 'B', responseId: 'rB' }).commit();
    assert.equal(store.getChatIdByResponseId('rA'), 'A');
    store.forgetChat('A');
    assert.equal(store.getChatIdByResponseId('rA'), null);
    assert.equal([...store.pool.values()].some(s => s.chatId === 'A'), false);
    assert.equal(store.drain('shutdown'), 1);
    assert.deepEqual(evicted, [['B', 'shutdown']]);
    assert.equal(store.pool.size, 0);
    assert.equal(store.responseToChat.size, 0);
});

check('#1/#5/#6 turnChatOwnership: abort keeps session+chat; ownership follows the chat really used', () => {
    const planWithSession = { session: { sid: 's' }, chatId: 'X' };
    // abort on a continued turn: session retained, chat must be kept
    let o = turnChatOwnership({ explicitChatId: null, result: { error: 'Client disconnected', aborted: true, chatId: 'X' }, plan: planWithSession });
    assert.deepEqual([o.sentToQwen, o.retained, o.keepOnFailure], [false, true, true]);
    // abort on turn 1 (no session): nothing to retain, chat is deletable
    o = turnChatOwnership({ explicitChatId: null, result: { error: 'x', aborted: true, chatId: 'N' }, plan: { session: null, chatId: null } });
    assert.deepEqual([o.retained, o.keepOnFailure], [false, false]);
    // abort whose chat is a retry-created chat (not the session's chat): deletable
    o = turnChatOwnership({ explicitChatId: null, result: { error: 'x', aborted: true, chatId: 'RETRY' }, plan: planWithSession });
    assert.deepEqual([o.retained, o.keepOnFailure], [false, false]);
    // 401 / 429 / quota leave the session intact; a plain 500 drops it
    for (const result of [{ status: 401, chatId: 'X' }, { status: 429, chatId: 'X' }, { quotaLimited: true, chatId: 'X' }]) {
        o = turnChatOwnership({ result: { error: 'e', ...result }, plan: planWithSession });
        assert.deepEqual([o.sentToQwen, o.retained], [false, true]);
    }
    o = turnChatOwnership({ result: { error: 'boom', status: 500, chatId: 'X' }, plan: planWithSession });
    assert.deepEqual([o.sentToQwen, o.retained, o.keepOnFailure], [true, false, false]);
    // ownership: only the chat the client supplied is the client's
    assert.equal(turnChatOwnership({ explicitChatId: 'A', result: { chatId: 'A' } }).usedClientChat, true);          // continued / precreated
    assert.equal(turnChatOwnership({ explicitChatId: 'A', result: { chatId: 'B' } }).usedClientChat, false);          // restart fallback -> proxy chat B
    assert.equal(turnChatOwnership({ explicitChatId: 'A', result: { chatId: 'RETRY' } }).usedClientChat, false);      // fresh-chat retry
    assert.equal(turnChatOwnership({ explicitChatId: null, result: { chatId: 'N' } }).usedClientChat, false);
    // the precreated chat of the client is kept when turn 1 fails (as before the session feature)
    o = turnChatOwnership({ explicitChatId: 'PRE', result: { error: 'boom', chatId: 'PRE' }, plan: { session: null, chatId: 'PRE', precreatedChat: true } });
    assert.equal(o.keepOnFailure, true);
});

check('#13 ctxHash includes the model (empty model keeps the legacy value); changing model starts a new chat', () => {
    assert.equal(ctxHash(TOOLS, 't2t', ''), ctxHash(TOOLS, 't2t'));
    assert.notEqual(ctxHash(TOOLS, 't2t', 'qwen3.7-plus'), ctxHash(TOOLS, 't2t', 'qwen3.8-max'));
    const store = new SessionStore();
    const m1 = [{ role: 'user', content: 'q1' }];
    mkPlanCommit(store, { messages: m1, chatId: 'X', responseId: 'r1', model: 'qwen3.7-plus', tools: TOOLS }).commit();
    const m2 = [...m1, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'q2' }];
    assert.equal(store.plan({ messages: m2, clientKey: 'ck', tools: TOOLS, model: 'qwen3.7-plus' }).kind, 'continue');
    assert.equal(store.plan({ messages: m2, clientKey: 'ck', tools: TOOLS, model: 'qwen3.8-max' }).kind, 'new');
});

check('#16 unscoped: format-only assistant changes keep the session; veto needs >1 candidate; diag explains divergence', () => {
    const base = [{ role: 'system', content: 'S' }, { role: 'user', content: 'hi' }];
    // single candidate + format-only change (markdown, re-wrapping) -> still continues, nothing was edited
    const one = new SessionStore();
    mkPlanCommit(one, { messages: base, chatId: 'X', responseId: 'r1', assistant: 'Hello world' }).commit();
    const reformatted = [...base, { role: 'assistant', content: '**Hello**\n  world\n' }, { role: 'user', content: 'next' }];
    const p1 = one.plan({ messages: reformatted, clientKey: 'ck' });
    assert.equal(p1.kind, 'continue');
    assert.equal(p1.reason, 'history_match');
    assert.equal(p1.relaxed, false);

    // two candidates sharing the prefix: the matching assistant text wins, a non-matching one is vetoed
    const two = new SessionStore();
    mkPlanCommit(two, { messages: base, chatId: 'A', responseId: 'rA', assistant: 'A1' }).commit();
    mkPlanCommit(two, { messages: base, chatId: 'B', responseId: 'rB', assistant: 'B1' }).commit();
    const asA = [...base, { role: 'assistant', content: 'A1' }, { role: 'user', content: 'next' }];
    const pa = two.plan({ messages: asA, clientKey: 'ck' });
    assert.equal(pa.kind, 'continue');
    assert.equal(pa.chatId, 'A');
    const none = [...base, { role: 'assistant', content: 'Z9' }, { role: 'user', content: 'next' }];
    const pn = two.plan({ messages: none, clientKey: 'ck' });
    assert.equal(pn.kind, 'new');
    assert.equal(pn.reason, 'no_session');
    assert.ok(Array.isArray(pn.diag?.vetoed) && pn.diag.vetoed.length === 2);
    assert.equal(pn.diag.vetoed[0].role, 'assistant');

    // history_diverged reports where it diverged
    const div = new SessionStore();
    const d1 = [{ role: 'user', content: 'q1' }];
    mkPlanCommit(div, { messages: d1, convId: 'c', chatId: 'X', responseId: 'r1' }).commit();
    const dm = [...d1, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'q2' }];
    mkPlanCommit(div, { messages: dm, convId: 'c', chatId: 'X', responseId: 'r2' }).commit();
    const bad = [{ role: 'user', content: 'q1 [reminder injected]' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'q2' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'q3' }];
    const pd = div.plan({ messages: bad, clientKey: 'ck', convId: 'c' });
    assert.equal(pd.kind, 'new');
    assert.match(pd.reason, /^history_diverged@0\//);
    assert.equal(pd.diag.lcp, 0);
    assert.equal(pd.diag.incomingRole, 'user');
    assert.match(pd.diag.incomingPreview, /reminder injected/);
});

check('#11 delta prompt does not repeat system messages or the tool_choice instruction', () => {
    const history = [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'q1' }, { role: 'assistant', content: 'a1' }];
    const messages = [...history, { role: 'system', content: 'late reminder' }, { role: 'user', content: 'q2' }];
    const built = buildContinuationDeltaPrompt(messages, history.length, { tools: TOOLS, toolChoice: 'required' });
    assert.equal(built.messageContent, 'q2');
    assert.ok(!built.messageContent.includes('[System instruction]'));
    assert.ok(!built.messageContent.includes('IMPORTANT'));
    // the instruction still reaches Qwen exactly once, through system_message
    const sys = splitQwenToolPrompt(messages.filter(m => m.role === 'system'), TOOLS, 'required').systemMessage;
    assert.equal(sys.split('You MUST call at least one tool').length - 1, 1);
});

check('#12 a bare 404 is a weak stale signal (one fresh-chat retry); explicit wording is strong', () => {
    assert.equal(isWeakStaleChatSignal({ status: 404, error: 'Not Found' }), true);
    assert.equal(isWeakStaleChatSignal({ status: 404 }), true);
    assert.equal(isWeakStaleChatSignal({ status: 404, error: 'The chat does not exist' }), false);
    assert.equal(isWeakStaleChatSignal({ errorBody: '{"data":{"code":"chat_not_exist"}}' }), false);
    assert.equal(isWeakStaleChatSignal({ status: 500, error: 'boom' }), false);
    assert.equal(isWeakStaleChatSignal({ status: 404, error: 'Model not found' }), false);
});

check('static wiring of the review fixes (routes.js / chat.js / index.js / config.js)', () => {
    const read = rel => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
    const routesSrc = read('src/api/routes.js');
    const chatSrc = read('src/api/chat.js');
    const indexSrc = read('index.js');
    const configSrc = read('src/config.js');
    assert.ok(routesSrc.includes('turnChatOwnership('), 'finalizeTurn uses turnChatOwnership');
    assert.ok(routesSrc.includes('keepChat: own.keepOnFailure'));
    assert.ok(routesSrc.includes('proxyCreated: !own.usedClientChat'));
    assert.ok(routesSrc.includes('sessionPlan && !turnCommitted'));
    assert.ok(routesSrc.includes('sessionPlan && !turnCommitted && !turnFinalized'), 'catch must not re-fail a session finalizeTurn already settled');
    assert.ok(routesSrc.includes('model: planModel'), 'plan() hashes the resolved model, not the raw request value');
    assert.ok(routesSrc.includes("promptText: isContinueOrFork ? ''"));
    assert.ok(routesSrc.includes('allowUnscoped: SESSION_ALLOW_UNSCOPED'));
    assert.ok(routesSrc.includes('sessionStore.startPruneTimer()'));
    assert.ok(!/deleteChatV2\(session\.chatId\)/.test(routesSrc), 'evict handler goes through deleteQwenChatOnce');
    assert.ok(/options\.chatCreatedHere\s*&& shouldDeleteChat\(\{[^}]*failed: true \}\)\) \{\s*deleteChatV2\(chatId\)/.test(chatSrc), 'abandoned chat is deleted only when the cleanup policy says so (#11)');
    assert.ok(!chatSrc.includes('!options.keepChat'));
    assert.ok(chatSrc.includes('isWeakStaleChatSignal(response)'));
    assert.ok(indexSrc.includes('drainSessionChats('));
    assert.ok(indexSrc.indexOf('drainSessionChats(') < indexSrc.indexOf('shutdownBrowser(), new Promise'));
    assert.ok(configSrc.includes('SESSION_ALLOW_UNSCOPED'));
    assert.ok(configSrc.includes('SPLIT_HISTORY_OVERRIDDEN_BY_SESSION'));
});

check('SPLIT_HISTORY_USER_MESSAGE is forced off when USE_RESPONSE_ID_PARENT=true', () => {
    const configUrl = new URL('../../src/config.js', import.meta.url).href;
    const readFlag = (envOverrides) => {
        const env = { ...process.env };
        for (const [k, v] of Object.entries(envOverrides)) {
            if (v === undefined) delete env[k];
            else env[k] = v;
        }
        return JSON.parse(
            execFileSync(
                process.execPath,
                ['--input-type=module', '-e', `import * as cfg from ${JSON.stringify(configUrl)}; console.log(JSON.stringify({ useResp: cfg.USE_RESPONSE_ID_PARENT, split: cfg.SPLIT_HISTORY_USER_MESSAGE, overridden: cfg.SPLIT_HISTORY_OVERRIDDEN_BY_SESSION }));`],
                { env, encoding: 'utf8' }
            ).trim()
        );
    };
    assert.deepEqual(readFlag({ USE_RESPONSE_ID_PARENT: undefined, SPLIT_HISTORY_USER_MESSAGE: '1' }), { useResp: true, split: false, overridden: true });
    assert.deepEqual(readFlag({ USE_RESPONSE_ID_PARENT: 'true', SPLIT_HISTORY_USER_MESSAGE: '1' }), { useResp: true, split: false, overridden: true });
    assert.deepEqual(readFlag({ USE_RESPONSE_ID_PARENT: 'false', SPLIT_HISTORY_USER_MESSAGE: '1' }), { useResp: false, split: true, overridden: false });
    assert.deepEqual(readFlag({ USE_RESPONSE_ID_PARENT: 'false', SPLIT_HISTORY_USER_MESSAGE: '0' }), { useResp: false, split: false, overridden: false });
});

console.log('\nAssistant text in the delta (Stop, then continue):');

const STOP_HEAD = [{ role: 'system', content: 'Sys' }, { role: 'user', content: 'Stop q1' }];
function stopStore() {
    const store = new SessionStore();
    const p1 = store.plan({ messages: STOP_HEAD, clientKey: 'c1' });
    store.commit(p1, { chatId: 'chat-stop', responseId: 'resp-1', assistantContent: 'A1' });
    return store;
}
const STOP_MSGS = [...STOP_HEAD,
    { role: 'assistant', content: 'A1' },
    { role: 'user', content: 'q2' },
    { role: 'assistant', content: 'half written' },
    { role: 'user', content: 'q3' }];

check('a kept half reply after Stop continues the same chat from the last recorded responseId', () => {
    const p = stopStore().plan({ messages: STOP_MSGS, clientKey: 'c1' });
    assert.equal(p.kind, 'continue');
    assert.equal(p.reason, 'history_match_assistant_delta');
    assert.equal(p.chatId, 'chat-stop');
    assert.equal(p.parentId, 'resp-1');
    assert.equal(p.baseN, 3);
});
check('allowAssistantDelta:false keeps the legacy bad_delta -> new chat', () => {
    const p = stopStore().plan({ messages: STOP_MSGS, clientKey: 'c1', allowAssistantDelta: false });
    assert.equal(p.kind, 'new');
    assert.equal(p.reason, 'bad_delta');
});
check('an empty assistant message (Stop before any text) continues and renders as the plain delta', () => {
    const msgs = [...STOP_HEAD, { role: 'assistant', content: 'A1' }, { role: 'user', content: 'q2' },
        { role: 'assistant', content: '' }, { role: 'user', content: 'q3' }];
    const p = stopStore().plan({ messages: msgs, clientKey: 'c1' });
    assert.equal(p.kind, 'continue');
    assert.equal(p.parentId, 'resp-1');
    assert.equal(buildContinuationDeltaPrompt(msgs, p.baseN).messageContent, 'q2\n\nq3');
});
check('tool traffic or a trailing assistant message in the delta still falls back to a new chat', () => {
    const withToolCall = [...STOP_HEAD, { role: 'assistant', content: 'A1' }, { role: 'user', content: 'q2' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
        { role: 'user', content: 'q3' }];
    assert.equal(stopStore().plan({ messages: withToolCall, clientKey: 'c1' }).reason, 'bad_delta');
    const withToolResult = [...STOP_HEAD, { role: 'assistant', content: 'A1' }, { role: 'user', content: 'q2' },
        { role: 'assistant', content: 'half' }, { role: 'tool', tool_call_id: 'c9', content: 'x' }, { role: 'user', content: 'q3' }];
    assert.equal(stopStore().plan({ messages: withToolResult, clientKey: 'c1' }).reason, 'bad_delta');
    const endsOnAssistant = [...STOP_HEAD, { role: 'assistant', content: 'A1' }, { role: 'user', content: 'q2' }, { role: 'assistant', content: 'half' }];
    assert.equal(stopStore().plan({ messages: endsOnAssistant, clientKey: 'c1' }).kind, 'new');
});
check('the delta prompt is a labelled transcript only when assistant text is present', () => {
    const labelled = buildContinuationDeltaPrompt(STOP_MSGS, 3).messageContent;
    assert.ok(labelled.startsWith('[Turns since your last recorded reply'));
    const a = labelled.indexOf('User: q2');
    const b = labelled.indexOf('Assistant: half written');
    const c = labelled.indexOf('User: q3');
    assert.ok(a > 0 && b > a && c > b, labelled);
    const plain = [...STOP_HEAD, { role: 'assistant', content: 'A1' }, { role: 'user', content: 'q2' }];
    assert.equal(buildContinuationDeltaPrompt(plain, 3).messageContent, 'q2');
});
check('commit after the assistant-delta turn advances the session (next turn is an ordinary continue)', () => {
    const store = stopStore();
    const p = store.plan({ messages: STOP_MSGS, clientKey: 'c1' });
    store.beginTurn(p);
    store.commit(p, { chatId: p.chatId, responseId: 'resp-2', assistantContent: 'A3' });
    const next = store.plan({ messages: [...STOP_MSGS, { role: 'assistant', content: 'A3' }, { role: 'user', content: 'q4' }], clientKey: 'c1' });
    assert.equal(next.kind, 'continue');
    assert.equal(next.reason, 'history_match');
    assert.equal(next.parentId, 'resp-2');
});

console.log('\nEdited assistant text must reach Qwen (stale parentId guard):');

const EDIT_HEAD = [{ role: 'system', content: 'S' }, { role: 'user', content: 'how do we ship?' }];
function editStore(planOpts = {}) {
    const store = new SessionStore();
    const p1 = store.plan({ messages: EDIT_HEAD, clientKey: 'ck', ...planOpts });
    store.commit(p1, { chatId: 'chat-edit', responseId: 'R1', assistantContent: 'Deploy to PRODUCTION' });
    return store;
}
const EDITED = [...EDIT_HEAD, { role: 'assistant', content: 'Deploy to STAGING only' }, { role: 'user', content: 'ok, run it' }];

check('looseText ignores markdown/whitespace but not wording', () => {
    assert.equal(looseText('**Deploy**  to\n`PRODUCTION`'), looseText('Deploy to PRODUCTION'));
    assert.equal(looseText('- one\n- two'), looseText('one two'));
    assert.notEqual(looseText('Deploy to PRODUCTION'), looseText('Deploy to STAGING only'));
    assert.notEqual(looseText('do NOT delete'), looseText('do delete'));
    assert.equal(fpMessage({ role: 'assistant', content: 'a  **b**' }), fpMessage({ role: 'assistant', content: 'a b' }));
    assert.equal(fpMessage({ role: 'user', content: 'a' }), '');
    // fenced code is compared exactly (indentation is meaning), the prose around it is not
    const fence = (indent) => `Use:\n\`\`\`py\nif ok:\n${indent}run()\n\`\`\`\nDone.`;
    assert.notEqual(looseText(fence('    ')), looseText(fence('        ')));
    assert.equal(looseText('**Use:**\n```py\nif ok:\n    run()\n```\nDone.'), looseText(fence('    ')));
    // a fence inside a wider fence is content; ~~~ fences count too
    const nested = (indent) => `\`\`\`\`md\n\`\`\`py\nif ok:\n${indent}run()\n\`\`\`\n\`\`\`\``;
    assert.notEqual(looseText(nested('    ')), looseText(nested('        ')));
    const tilde = (indent) => `~~~py\nif ok:\n${indent}run()\n~~~`;
    assert.notEqual(looseText(tilde('    ')), looseText(tilde('        ')));
    // an unclosed fence is prose (markdown and indentation go), a closed one is code (both stay)
    assert.equal(looseText('x\n```\n**unclosed**\nkeep'), looseText('x\n```\nunclosed\nkeep'));
    assert.equal(looseText('x\n```\nunclosed  \n  keep'), looseText('x\n```\nunclosed\nkeep'));
    assert.notEqual(looseText('x\n```\n**kept**\n```'), looseText('x\n```\nkept\n```'));
    // an empty reply still has a fingerprint ('' is reserved for "none": tool-call turns); blank == empty
    assert.notEqual(fpMessage({ role: 'assistant', content: '' }), '');
    assert.equal(fpMessage({ role: 'assistant', content: ' \n **  ' }), fpMessage({ role: 'assistant', content: '' }));
    assert.equal(fpMessage({ role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'read' } }] }), '');
});
check('a reply committed empty is not silently continued once the client shows text for it', () => {
    const store = new SessionStore();
    const p1 = store.plan({ messages: EDIT_HEAD, clientKey: 'ck' });
    store.commit(p1, { chatId: 'chat-empty', responseId: 'R1', assistantContent: '' });
    const withText = [...EDIT_HEAD, { role: 'assistant', content: 'the full answer' }, { role: 'user', content: 'next' }];
    const edited = store.plan({ messages: withText, clientKey: 'ck' });
    assert.equal(edited.kind, 'new');
    assert.ok(edited.reason.startsWith('assistant_edited@'), edited.reason);
    const stillEmpty = [...EDIT_HEAD, { role: 'assistant', content: '' }, { role: 'user', content: 'next' }];
    assert.equal(store.plan({ messages: stillEmpty, clientKey: 'ck' }).kind, 'continue');
});
check('edited assistant text (single unscoped candidate) rebuilds the context instead of reusing the old parentId', () => {
    const p = editStore().plan({ messages: EDITED, clientKey: 'ck' });
    assert.equal(p.kind, 'new');
    assert.ok(p.reason.startsWith('assistant_edited@2/'), p.reason);
    assert.equal(p.chatId, null);
    assert.equal(p.parentId, null);
    assert.equal(p.diag.assistantEditedAt, 2);
});
check('the same edit is caught on the conversation_id path and on the explicit chat id path', () => {
    const viaConv = editStore({ convId: 'conv-1' }).plan({ messages: EDITED, clientKey: 'ck', convId: 'conv-1' });
    assert.equal(viaConv.kind, 'new');
    assert.ok(viaConv.reason.startsWith('assistant_edited@'), viaConv.reason);
    const viaChat = editStore().plan({ messages: EDITED, clientKey: 'ck', explicitChatId: 'chat-edit' });
    assert.equal(viaChat.kind, 'new');
    const viaChatAndParent = editStore().plan({ messages: EDITED, clientKey: 'ck', explicitChatId: 'chat-edit', explicitParentId: 'R1' });
    assert.equal(viaChatAndParent.kind, 'new');
    assert.equal(viaChatAndParent.reason, 'assistant_edited');
});
check('an unchanged or format-only assistant message still continues, with the old parentId', () => {
    const same = [...EDIT_HEAD, { role: 'assistant', content: 'Deploy to PRODUCTION' }, { role: 'user', content: 'ok, run it' }];
    const p = editStore().plan({ messages: same, clientKey: 'ck' });
    assert.equal(p.kind, 'continue');
    assert.equal(p.parentId, 'R1');
    const md = [...EDIT_HEAD, { role: 'assistant', content: '**Deploy** to `PRODUCTION`\n' }, { role: 'user', content: 'ok, run it' }];
    assert.equal(editStore().plan({ messages: md, clientKey: 'ck' }).kind, 'continue');
});
check('verifyAssistantText:false restores the legacy behaviour (edit ignored)', () => {
    const p = editStore().plan({ messages: EDITED, clientKey: 'ck', verifyAssistantText: false });
    assert.equal(p.kind, 'continue');
    assert.equal(p.parentId, 'R1');
    assert.equal(p.relaxed, true);
});
check('an edit deep in the history forks from the last checkpoint before it, resending the corrected text', () => {
    const store = new SessionStore();
    const m1 = [{ role: 'system', content: 'S' }, { role: 'user', content: 'u1' }];
    const p1 = store.plan({ messages: m1, clientKey: 'ck' });
    store.commit(p1, { chatId: 'chat-deep', responseId: 'R1', assistantContent: 'A1' });
    const m2 = [...m1, { role: 'assistant', content: 'A1' }, { role: 'user', content: 'u2' }];
    const p2 = store.plan({ messages: m2, clientKey: 'ck' });
    store.beginTurn(p2);
    store.commit(p2, { chatId: p2.chatId, responseId: 'R2', assistantContent: 'A2 original' });
    const m3 = [...m2, { role: 'assistant', content: 'A2 original' }, { role: 'user', content: 'u3' }];
    const p3 = store.plan({ messages: m3, clientKey: 'ck' });
    store.beginTurn(p3);
    store.commit(p3, { chatId: p3.chatId, responseId: 'R3', assistantContent: 'A3' });
    const edited = [...m2, { role: 'assistant', content: 'A2 CORRECTED' }, { role: 'user', content: 'u3' },
        { role: 'assistant', content: 'A3' }, { role: 'user', content: 'u4' }];
    const p = store.plan({ messages: edited, clientKey: 'ck' });
    assert.equal(p.kind, 'fork');
    assert.ok(p.reason.startsWith('assistant_edited@4/'), p.reason);
    assert.equal(p.parentId, 'R1');
    assert.equal(p.baseN, 3);
    const prompt = buildContinuationDeltaPrompt(edited, p.baseN).messageContent;
    assert.ok(prompt.includes('Assistant: A2 CORRECTED') && !prompt.includes('A2 original'), prompt);
    const noDelta = store.plan({ messages: edited, clientKey: 'ck', allowAssistantDelta: false });
    assert.equal(noDelta.kind, 'new');
});
check('explicit chat + parent id (known session): the user message before a kept half reply is not dropped', () => {
    const p = stopStore().plan({ messages: STOP_MSGS, clientKey: 'c1', explicitChatId: 'chat-stop', explicitParentId: 'resp-1' });
    assert.equal(p.kind, 'continue');
    assert.equal(p.reason, 'explicit_parent_match');
    assert.equal(p.baseN, 3);
    const prompt = buildContinuationDeltaPrompt(STOP_MSGS, p.baseN).messageContent;
    assert.ok(prompt.includes('User: q2') && prompt.includes('Assistant: half written') && prompt.includes('User: q3'), prompt);
    const chatOnly = stopStore().plan({ messages: STOP_MSGS, clientKey: 'c1', explicitChatId: 'chat-stop' });
    assert.equal(chatOnly.kind, 'continue');
    assert.equal(chatOnly.reason, 'explicit_chat_session_match');
    assert.equal(chatOnly.baseN, 3);
});
check('explicit ids + a re-sent history edited before the last assistant is rebuilt, not trusted tail-only', () => {
    const idsOf = { explicitChatId: 'chat-edit', explicitParentId: 'R1' };
    const both = [EDIT_HEAD[0], { role: 'user', content: 'how do we ship? (edited)' },
        { role: 'assistant', content: 'Deploy to STAGING only' }, { role: 'user', content: 'Use the target above.' }];
    const p = editStore().plan({ messages: both, clientKey: 'ck', ...idsOf });
    assert.equal(p.kind, 'new');
    assert.equal(p.reason, 'explicit_history_diverged');
    assert.equal(p.parentId, null);
    assert.equal(p.diag.lcp, 1);
    assert.equal(p.diag.recorded, 3);
    const userOnly = [EDIT_HEAD[0], { role: 'user', content: 'how do we ship? (edited)' },
        { role: 'assistant', content: 'Deploy to PRODUCTION' }, { role: 'user', content: 'Use the target above.' }];
    assert.equal(editStore().plan({ messages: userOnly, clientKey: 'ck', ...idsOf }).kind, 'new');
    // The two switches are independent (#3): an edited USER message is still caught with the assistant-text check off.
    const assistantOff = editStore().plan({ messages: both, clientKey: 'ck', ...idsOf, verifyAssistantText: false });
    assert.equal(assistantOff.kind, 'new');
    assert.equal(assistantOff.reason, 'explicit_history_diverged');
    const off = editStore().plan({ messages: both, clientKey: 'ck', ...idsOf, verifyAssistantText: false, verifyExplicitHistory: false });
    assert.equal(off.kind, 'continue');
    assert.equal(off.reason, 'explicit_parent_id');
});
check('explicit ids: a client that only sends new messages, or branches from an earlier parent, keeps the trusted fallback', () => {
    const idsOf = { explicitChatId: 'chat-edit', explicitParentId: 'R1' };
    for (const tail of [[{ role: 'user', content: 'Use the target above.' }], [EDIT_HEAD[0], { role: 'user', content: 'Use the target above.' }]]) {
        const p = editStore().plan({ messages: tail, clientKey: 'ck', ...idsOf });
        assert.equal(p.kind, 'continue');
        assert.equal(p.reason, 'explicit_parent_id');
        assert.equal(p.parentId, 'R1');
    }
    const store = editStore();
    const m2 = [...EDIT_HEAD, { role: 'assistant', content: 'Deploy to PRODUCTION' }, { role: 'user', content: 'and then?' }];
    const p2 = store.plan({ messages: m2, clientKey: 'ck' });
    store.beginTurn(p2);
    store.commit(p2, { chatId: 'chat-edit', responseId: 'R2', assistantContent: 'Then verify' });
    const branch = [...EDIT_HEAD, { role: 'assistant', content: 'Deploy to PRODUCTION' }, { role: 'user', content: 'and then? (different)' }];
    const pb = store.plan({ messages: branch, clientKey: 'ck', ...idsOf });
    assert.notEqual(pb.kind, 'new');
    assert.equal(pb.parentId, 'R1');
});
check('SESSION_ASSISTANT_DELTA / SESSION_VERIFY_ASSISTANT_TEXT default to true and honour false; routes.js passes both to plan()', () => {
    const configUrl = new URL('../../src/config.js', import.meta.url).href;
    const read = (name, value) => {
        const env = { ...process.env };
        if (value === undefined) delete env[name];
        else env[name] = value;
        return JSON.parse(execFileSync(
            process.execPath,
            ['--input-type=module', '-e', `import * as cfg from ${JSON.stringify(configUrl)}; console.log(JSON.stringify(cfg[${JSON.stringify(name)}]))`],
            { env, encoding: 'utf8' }
        ).trim());
    };
    for (const name of ['SESSION_ASSISTANT_DELTA', 'SESSION_VERIFY_ASSISTANT_TEXT', 'SESSION_VERIFY_EXPLICIT_HISTORY']) {
        assert.equal(read(name, undefined), true, name);
        assert.equal(read(name, 'false'), false, name);
        assert.equal(read(name, '1'), true, name);
    }
    const routes = fs.readFileSync(new URL('../../src/api/routes.js', import.meta.url), 'utf8');
    assert.ok(routes.includes('allowAssistantDelta: SESSION_ASSISTANT_DELTA'));
    assert.ok(routes.includes('verifyAssistantText: SESSION_VERIFY_ASSISTANT_TEXT'));
    assert.ok(routes.includes('verifyExplicitHistory: SESSION_VERIFY_EXPLICIT_HISTORY'));
});

console.log('\nReview follow-ups (fences, empty replies, explicit ids and system prompts):');

check('looseText: blank lines around or between fences are not content, the order of prose and code is', () => {
    assert.equal(looseText('\n```py\nx\n```'), looseText('```py\nx\n```'));
    assert.equal(looseText('```a\n1\n```\n\n```b\n2\n```'), looseText('```a\n1\n```\n```b\n2\n```'));
    assert.equal(looseText('x\n```py\n1\n```\n'), looseText('x\n```py\n1\n```'));
    assert.notEqual(looseText('x\n```py\n1\n```'), looseText('```py\n1\n```\nx'));
});
check('a commit that recorded no text is an edit when the client resends the full reply (also with explicit ids)', () => {
    const store = new SessionStore();
    const head = [{ role: 'system', content: 'S' }, { role: 'user', content: 'q1' }];
    const p1 = store.plan({ messages: head, clientKey: 'ck' });
    store.commit(p1, { chatId: 'chat-lost', responseId: 'R1', assistantContent: '' });
    const resent = [...head, { role: 'assistant', content: 'the full reply' }, { role: 'user', content: 'q2' }];
    const p = store.plan({ messages: resent, clientKey: 'ck' });
    assert.equal(p.kind, 'new');
    assert.ok(p.reason.startsWith('assistant_edited@2/'), p.reason);
    const stillEmpty = [...head, { role: 'assistant', content: '' }, { role: 'user', content: 'q2' }];
    const same = store.plan({ messages: stillEmpty, clientKey: 'ck' });
    assert.equal(same.kind, 'continue');
    assert.equal(same.parentId, 'R1');
    const explicit = store.plan({ messages: resent, clientKey: 'ck', explicitChatId: 'chat-lost', explicitParentId: 'R1' });
    assert.equal(explicit.kind, 'new');
    assert.equal(explicit.reason, 'assistant_edited');
});
check('a cached-empty session cannot outrank an exact fingerprint match by having a longer prefix', () => {
    const store = new SessionStore();
    const head = [{ role: 'user', content: 'Help' }];
    const pB = store.plan({ messages: head, clientKey: 'ck' });
    store.commit(pB, { chatId: 'chat-B', responseId: 'rB', assistantContent: 'Answer B' });
    const pA = store.plan({ messages: head, clientKey: 'ck', forceNewChat: true });
    store.commit(pA, { chatId: 'chat-A', responseId: 'rA', assistantContent: '' });
    const a2 = [...head, { role: 'assistant', content: '' }, { role: 'user', content: 'More' }];
    const pA2 = store.plan({ messages: a2, clientKey: 'ck' });
    assert.equal(pA2.chatId, 'chat-A');
    store.beginTurn(pA2);
    store.commit(pA2, { chatId: 'chat-A', responseId: 'rA2', assistantContent: 'A2' });
    // A now has the longer prefix (4 vs 2) but its recorded reply is empty: the exact match must win.
    const incoming = [...head, { role: 'assistant', content: 'Answer B' }, { role: 'user', content: 'More' }];
    const p = store.plan({ messages: incoming, clientKey: 'ck' });
    assert.equal(p.kind, 'continue');
    assert.equal(p.chatId, 'chat-B');
    assert.equal(p.parentId, 'rB');
});
check('explicit ids: a system prompt that changes every turn is not an edit; real edits behind it still are', () => {
    const store = new SessionStore();
    const first = [{ role: 'system', content: 'Today is Monday' }, { role: 'user', content: 'q1' }];
    const p1 = store.plan({ messages: first, clientKey: 'ck' });
    store.commit(p1, { chatId: 'chat-sys', responseId: 'R1', assistantContent: 'A1' });
    const idsOf = { explicitChatId: 'chat-sys', explicitParentId: 'R1' };
    const sys2 = { role: 'system', content: 'Today is Tuesday' };
    const next = [sys2, { role: 'user', content: 'q1' }, { role: 'assistant', content: 'A1' }, { role: 'user', content: 'q2' }];
    const p = store.plan({ messages: next, clientKey: 'ck', ...idsOf });
    assert.equal(p.kind, 'continue');
    assert.equal(p.reason, 'explicit_parent_id');
    assert.equal(p.parentId, 'R1');
    const assistantEdit = [sys2, next[1], { role: 'assistant', content: 'CHANGED' }, next[3]];
    const e = store.plan({ messages: assistantEdit, clientKey: 'ck', ...idsOf });
    assert.equal(e.kind, 'new');
    assert.equal(e.reason, 'assistant_edited');
    const userEdit = [sys2, { role: 'user', content: 'q1 (edited)' }, next[2], next[3]];
    assert.equal(store.plan({ messages: userEdit, clientKey: 'ck', ...idsOf }).reason, 'explicit_history_diverged');
});
check('explicit ids: a history that was edited and then cut short is rebuilt; a window and a tail-only client keep their chat', () => {
    const store = new SessionStore();
    const m1 = [{ role: 'user', content: 'Deploy to PRODUCTION?' }];
    const p1 = store.plan({ messages: m1, clientKey: 'ck' });
    store.commit(p1, { chatId: 'chat-cut', responseId: 'R1', assistantContent: 'Yes, deploying to PRODUCTION' });
    const m2 = [...m1, { role: 'assistant', content: 'Yes, deploying to PRODUCTION' }, { role: 'user', content: 'And then?' }];
    const p2 = store.plan({ messages: m2, clientKey: 'ck' });
    store.beginTurn(p2);
    store.commit(p2, { chatId: 'chat-cut', responseId: 'R2', assistantContent: 'Then verify' });    // 4 messages recorded
    const idsOf = { explicitChatId: 'chat-cut', explicitParentId: 'R2' };
    const asst = (content) => ({ role: 'assistant', content });
    const usr = (content) => ({ role: 'user', content });
    const target = usr('Use the target above.');
    // 3 messages, shorter than the 4 recorded: the count must not make an edited history look like new input
    const userEdited = store.plan({ messages: [usr('Deploy to STAGING?'), asst('Yes, deploying to PRODUCTION'), target], clientKey: 'ck', ...idsOf });
    assert.equal(userEdited.kind, 'new');
    assert.equal(userEdited.reason, 'explicit_history_diverged');
    const assistantEdited = store.plan({ messages: [m1[0], asst('Yes, deploying to STAGING only'), target], clientKey: 'ck', ...idsOf });
    assert.equal(assistantEdited.kind, 'new');
    assert.equal(assistantEdited.reason, 'assistant_edited');
    // rewound without any edit: the chat still contains the dropped turns
    const rewound = store.plan({ messages: [m1[0], asst('Yes, deploying to PRODUCTION'), target], clientKey: 'ck', ...idsOf });
    assert.equal(rewound.kind, 'new');
    assert.equal(rewound.reason, 'explicit_history_diverged');
    // a window of recent turns (oldest trimmed) and a client that sends only new input stay on the trusted fallback
    const windowed = store.plan({ messages: [usr('And then?'), asst('Then verify'), target], clientKey: 'ck', ...idsOf });
    assert.equal(windowed.kind, 'continue');
    assert.equal(windowed.reason, 'explicit_parent_id');
    const tailOnly = store.plan({ messages: [target], clientKey: 'ck', ...idsOf });
    assert.equal(tailOnly.kind, 'continue');
    assert.equal(tailOnly.reason, 'explicit_parent_id');
    // the switch turns off only the history rule
    const off = store.plan({ messages: [usr('Deploy to STAGING?'), asst('Yes, deploying to PRODUCTION'), target], clientKey: 'ck', ...idsOf, verifyExplicitHistory: false });
    assert.equal(off.kind, 'continue');
});
check('verifyExplicitHistory:false turns off only the re-sent-history rule, not the assistant-edit guard', () => {
    const store = new SessionStore();
    const first = [{ role: 'system', content: 'S' }, { role: 'user', content: 'q1' }];
    const p1 = store.plan({ messages: first, clientKey: 'ck' });
    store.commit(p1, { chatId: 'chat-flag', responseId: 'R1', assistantContent: 'A1' });
    const idsOf = { explicitChatId: 'chat-flag', explicitParentId: 'R1', verifyExplicitHistory: false };
    const userEdit = [first[0], { role: 'user', content: 'q1 (edited)' }, { role: 'assistant', content: 'A1' }, { role: 'user', content: 'q2' }];
    const u = store.plan({ messages: userEdit, clientKey: 'ck', ...idsOf });
    assert.equal(u.kind, 'continue');
    assert.equal(u.reason, 'explicit_parent_id');
    const assistantEdit = [first[0], first[1], { role: 'assistant', content: 'CHANGED' }, { role: 'user', content: 'q2' }];
    assert.equal(store.plan({ messages: assistantEdit, clientKey: 'ck', ...idsOf }).reason, 'assistant_edited');
});

console.log('\nReview round 3 (live chat kept, explicit-id windows, delta-only, attachments):');

// --- #1 a chat a fresher session still uses is never deleted by an older record's expiry
check('#1 explicit-id turn on a proxy-created chat is linked to its session: no stale record, no delete', () => {
    const evicted = [];
    const store = new SessionStore({ idleTtlMs: 100, onEvict: (s, why) => evicted.push([s.chatId, why]) });
    const HEAD = [{ role: 'system', content: 'S' }, { role: 'user', content: 'q1' }];
    const p1 = store.plan({ messages: HEAD, clientKey: 'ck', now: 1000 });
    store.commit(p1, { chatId: 'chat-live', responseId: 'R1', assistantContent: 'A1', proxyCreated: true, now: 1000 });
    const p2 = store.plan({ messages: [HEAD[0], { role: 'user', content: 'q2' }], clientKey: 'ck', explicitChatId: 'chat-live', explicitParentId: 'R1', now: 1089 });
    assert.equal(p2.kind, 'continue');
    assert.ok(p2.session, 'the plan must carry the session that already tracks this chat');
    store.beginTurn(p2);
    store.commit(p2, { chatId: 'chat-live', responseId: 'R2', assistantContent: 'A2', hadExplicitChatId: true, now: 1089 });
    assert.equal(store.snapshot().sessions.length, 1, 'one record per chat');
    store.prune(1130);   // 130ms after the first turn, 41ms after the last use
    assert.deepEqual(evicted, []);
    assert.equal(store.snapshot().sessions.length, 1);
    store.prune(1300);   // now really idle
    assert.equal(store.snapshot().sessions.length, 0);
});
check('#1 fallback plans (no session) are adopted on commit; an expiring sibling never evicts a chat still in use', () => {
    const evicted = [];
    const store = new SessionStore({ idleTtlMs: 100, onEvict: (s, why) => evicted.push([s.chatId, why]) });
    const HEAD = [{ role: 'system', content: 'S' }, { role: 'user', content: 'q1' }];
    const p1 = store.plan({ messages: HEAD, clientKey: 'ck', now: 1000 });
    store.commit(p1, { chatId: 'chat-live', responseId: 'R1', assistantContent: 'A1', proxyCreated: true, now: 1000 });
    // parent id that is NOT the recorded head (a branch) -> trusted fallback without a session
    const p2 = store.plan({ messages: [{ role: 'user', content: 'branch' }], clientKey: 'ck', explicitChatId: 'chat-live', explicitParentId: 'R0', now: 1089 });
    assert.equal(p2.kind, 'continue');
    assert.equal(p2.session, null);
    store.commit(p2, { chatId: 'chat-live', responseId: 'R2', assistantContent: 'B', hadExplicitChatId: true, now: 1089 });
    assert.equal(store.snapshot().sessions.length, 1, 'the old record for the same chat is replaced');
    store.prune(1130);
    assert.deepEqual(evicted, []);
    // two records for one chat can still exist (concurrent turns): the older one expiring alone must not evict the chat
    const s2 = new SessionStore({ idleTtlMs: 100, onEvict: (s, why) => evicted.push([s.chatId, why]) });
    const mk = (sid, lastUsedAt) => ({ sid, chatId: 'chat-x', responseId: 'R', hashes: ['h'], fps: [''], ctx: 'c', convId: '', clientKey: '',
        checkpoints: [], turns: 2, createdAt: lastUsedAt, lastUsedAt, inFlight: false, proxyCreated: true, hadExplicitChatId: false });
    s2.pool.set('old', mk('old', 1000));
    s2.pool.set('new', mk('new', 1089));
    s2.prune(1130);
    assert.deepEqual(evicted, [], 'chat-x is still used by the fresher record');
    s2.prune(1300);
    assert.deepEqual(evicted.map(e => e[0]), ['chat-x'], 'evicted once the last record goes');
});

// --- #2 / #3 a window of recent turns is checked message by message, hash and assistant text
function windowStore() {
    const store = new SessionStore();
    const S = { role: 'system', content: 'S' };
    const msgs = [S, { role: 'user', content: 'Q1' }];
    const turns = [['A1', 'R1'], ['Deploy to PRODUCTION', 'R2'], ['A3', 'R3']];
    const users = ['Q2', 'Q3', 'Q4'];
    let ids = 0;
    for (const [i, [text, rid]] of turns.entries()) {
        const p = store.plan({ messages: msgs, clientKey: 'ck' });
        store.beginTurn(p);
        store.commit(p, { chatId: 'chat-win', responseId: rid, assistantContent: text });
        msgs.push({ role: 'assistant', content: text }, { role: 'user', content: users[i] });
        ids++;
    }
    return { store, S, msgs };   // recorded: [S, Q1, A1, Q2, PROD, Q3, A3] (+ Q4 not answered)
}
const WIN_IDS = { explicitChatId: 'chat-win', explicitParentId: 'R3', clientKey: 'ck' };
check('#2 a window that repeats the recorded turns exactly keeps the session (only the new question is sent)', () => {
    const { store, S } = windowStore();
    const w = [S, { role: 'user', content: 'Q3' }, { role: 'assistant', content: 'A3' }, { role: 'user', content: 'Q4' }];
    const p = store.plan({ messages: w, ...WIN_IDS });
    assert.equal(p.kind, 'continue');
    assert.equal(p.parentId, 'R3');
    assert.ok(p.session, 'linked to the recorded session');
    assert.equal(p.baseN, 3);
    assert.equal(p.hashes.length, 8, 'recorded history + the new question');
    const prompt = buildContinuationDeltaPrompt(w, p.baseN).messageContent;
    assert.equal(prompt, 'Q4');
});
check('#2 an assistant message edited INSIDE the window is not trusted (PRODUCTION -> STAGING)', () => {
    const { store, S } = windowStore();
    const w = [S, { role: 'user', content: 'Q2' }, { role: 'assistant', content: 'Deploy to STAGING' }, { role: 'user', content: 'Q3' },
        { role: 'assistant', content: 'A3' }, { role: 'user', content: 'Q4' }];
    const p = store.plan({ messages: w, ...WIN_IDS });
    assert.equal(p.kind, 'new');
    assert.equal(p.reason, 'assistant_edited');
    assert.equal(p.parentId, null);
    assert.equal(p.diag.assistantEditedAt, 2);
    // the issue's shape: parent = head of the turn that carried PRODUCTION
    const q = store.plan({ messages: [S, { role: 'user', content: 'Q2' }, { role: 'assistant', content: 'Deploy to STAGING' }, { role: 'user', content: 'new question' }],
        explicitChatId: 'chat-win', explicitParentId: 'R3', clientKey: 'ck' });
    assert.equal(q.kind, 'new');
    // formatting-only differences are not an edit
    const md = [S, { role: 'user', content: 'Q2' }, { role: 'assistant', content: '**Deploy** to `PRODUCTION`' }, { role: 'user', content: 'Q3' },
        { role: 'assistant', content: 'A3' }, { role: 'user', content: 'Q4' }];
    assert.equal(store.plan({ messages: md, ...WIN_IDS }).kind, 'continue');
});
check('#2 a user message changed later in the window is not trusted either', () => {
    const { store, S } = windowStore();
    const w = [S, { role: 'user', content: 'Q2' }, { role: 'assistant', content: 'Deploy to PRODUCTION' }, { role: 'user', content: 'Q3 (edited)' },
        { role: 'assistant', content: 'A3' }, { role: 'user', content: 'Q4' }];
    const p = store.plan({ messages: w, ...WIN_IDS });
    assert.equal(p.kind, 'new');
    assert.equal(p.reason, 'explicit_history_diverged');
});
check('#2 the same text at an earlier position does not vouch for a window (position matters)', () => {
    const { store, S } = windowStore();
    // 'Q2' also exists once; the window below puts A3 right after Q2, which is not how the chat holds them
    const w = [S, { role: 'user', content: 'Q2' }, { role: 'assistant', content: 'A3' }, { role: 'user', content: 'Q4' }];
    const p = store.plan({ messages: w, ...WIN_IDS });
    assert.equal(p.kind, 'new');
});
check('#3 the assistant-text and explicit-history checks are independent switches', () => {
    const { store, S } = windowStore();
    const asstEdit = [S, { role: 'user', content: 'Q2' }, { role: 'assistant', content: 'Deploy to STAGING' }, { role: 'user', content: 'Q3' },
        { role: 'assistant', content: 'A3' }, { role: 'user', content: 'Q4' }];
    const userEdit = [S, { role: 'user', content: 'Q2 (edited)' }, { role: 'assistant', content: 'Deploy to PRODUCTION' }, { role: 'user', content: 'Q3' },
        { role: 'assistant', content: 'A3' }, { role: 'user', content: 'Q4' }];
    const run = (messages, flags) => store.plan({ messages, ...WIN_IDS, ...flags });
    // SESSION_VERIFY_ASSISTANT_TEXT=false, SESSION_VERIFY_EXPLICIT_HISTORY=true
    assert.equal(run(userEdit, { verifyAssistantText: false, verifyExplicitHistory: true }).kind, 'new');
    assert.equal(run(asstEdit, { verifyAssistantText: false, verifyExplicitHistory: true }).kind, 'continue');
    // SESSION_VERIFY_ASSISTANT_TEXT=true, SESSION_VERIFY_EXPLICIT_HISTORY=false
    assert.equal(run(userEdit, { verifyAssistantText: true, verifyExplicitHistory: false }).kind, 'continue');
    assert.equal(run(asstEdit, { verifyAssistantText: true, verifyExplicitHistory: false }).kind, 'new');
    // both off: the ids are trusted
    assert.equal(run(userEdit, { verifyAssistantText: false, verifyExplicitHistory: false }).kind, 'continue');
    assert.equal(run(asstEdit, { verifyAssistantText: false, verifyExplicitHistory: false }).kind, 'continue');
    // both on: both caught
    assert.equal(run(userEdit, {}).kind, 'new');
    assert.equal(run(asstEdit, {}).kind, 'new');
});
check('#3 plan() routes.js wiring: both flags reach plan() as separate options (source)', () => {
    const src = fs.readFileSync(new URL('../../src/api/routes.js', import.meta.url), 'utf8');
    assert.ok(/verifyAssistantText: SESSION_VERIFY_ASSISTANT_TEXT/.test(src));
    assert.ok(/verifyExplicitHistory: SESSION_VERIFY_EXPLICIT_HISTORY/.test(src));
    const body = fs.readFileSync(new URL('../../src/api/sessionStore.js', import.meta.url), 'utf8');
    assert.equal(/if \(matched && verifyAssistantText\) \{/.test(body), false, 'verifyExplicitHistory must not live inside the verifyAssistantText branch');
});

// --- #4 chat id + only the new message: the known head is the parent
check('#4 chat_id + only new user message continues from the recorded response id, not a parentless chat', () => {
    const store = new SessionStore();
    const S = { role: 'system', content: 'S' };
    const p0 = store.plan({ messages: [S, { role: 'user', content: 'Q1' }], clientKey: 'ck', explicitChatId: 'chat-pre' });
    assert.equal(p0.reason, 'precreated_empty_chat');   // a chat nobody has answered in yet
    assert.equal(p0.parentId, null);
    store.commit(p0, { chatId: 'chat-pre', responseId: 'R1', assistantContent: 'A1', hadExplicitChatId: true });
    const p1 = store.plan({ messages: [S, { role: 'user', content: 'Q2' }], clientKey: 'ck', explicitChatId: 'chat-pre' });
    assert.equal(p1.kind, 'continue');
    assert.equal(p1.reason, 'explicit_chat_delta');
    assert.equal(p1.chatId, 'chat-pre');
    assert.equal(p1.parentId, 'R1');
    assert.ok(p1.session);
    assert.equal(buildContinuationDeltaPrompt([S, { role: 'user', content: 'Q2' }], p1.baseN).messageContent, 'Q2');
    store.beginTurn(p1);
    store.commit(p1, { chatId: 'chat-pre', responseId: 'R2', assistantContent: 'A2', hadExplicitChatId: true });
    const snap = store.snapshot().sessions;
    assert.equal(snap.length, 1);
    assert.equal(snap[0].messagesCount, 5, 'recorded history: S Q1 A1 Q2 A2');
    // the NEXT request may carry the whole history: it must line up with what the delta turn recorded
    const full = [S, { role: 'user', content: 'Q1' }, { role: 'assistant', content: 'A1' }, { role: 'user', content: 'Q2' },
        { role: 'assistant', content: 'A2' }, { role: 'user', content: 'Q3' }];
    const p2 = store.plan({ messages: full, clientKey: 'ck', explicitChatId: 'chat-pre' });
    assert.equal(p2.kind, 'continue');
    assert.equal(p2.reason, 'explicit_chat_session_match');
    assert.equal(p2.parentId, 'R2');
    // ids + only the new message, with a session the store knows
    const p3 = store.plan({ messages: [{ role: 'user', content: 'Q3' }], clientKey: 'ck', explicitChatId: 'chat-pre', explicitParentId: 'R2' });
    assert.equal(p3.kind, 'continue');
    assert.ok(p3.session, 'explicit chat + parent delta stays linked to the session');
    assert.equal(p3.hashes.length, 6);
});
check('#4 what stays as before: unknown chat, a retried first turn, tool-only deltas', () => {
    const store = new SessionStore();
    const S = { role: 'system', content: 'S' };
    const unknown = store.plan({ messages: [S, { role: 'user', content: 'Q1' }], clientKey: 'ck', explicitChatId: 'never-seen' });
    assert.equal(unknown.reason, 'precreated_empty_chat');
    const p0 = store.plan({ messages: [S, { role: 'user', content: 'Q1' }], clientKey: 'ck', explicitChatId: 'chat-k' });
    store.commit(p0, { chatId: 'chat-k', responseId: 'R1', assistantContent: 'A1', hadExplicitChatId: true });
    const retry = store.plan({ messages: [S, { role: 'user', content: 'Q1' }], clientKey: 'ck', explicitChatId: 'chat-k' });
    assert.equal(retry.reason, 'precreated_empty_chat', 'resending the first turn is a rewind, not a delta');
    const toolOnly = store.plan({ messages: [S, { role: 'tool', tool_call_id: 't1', content: 'x' }], clientKey: 'ck', explicitChatId: 'chat-k' });
    assert.equal(toolOnly.reason, 'missing_response_id_for_chat');
});

// --- #5 attachment fingerprint = what the uploader reads
await checkAsync('#5 every attachment shape the uploader accepts moves the message fingerprint when its source changes', async () => {
    const { attachmentFromPart } = await import('../../src/api/attachmentParts.js');
    const shapes = {
        'image_url string': (u) => ({ type: 'image_url', image_url: u }),
        'image_url.url': (u) => ({ type: 'image_url', image_url: { url: u } }),
        'image.image': (u) => ({ type: 'image', image: u }),
        'image.url': (u) => ({ type: 'image', url: u }),
        'image.file': (u) => ({ type: 'image', file: u }),
        'file.file.file_data': (u) => ({ type: 'file', file: { filename: 'a.pdf', file_data: u } }),
        'file.file.data': (u) => ({ type: 'file', file: { filename: 'a.pdf', data: u } }),
        'file.file.url': (u) => ({ type: 'file', file: { filename: 'a.pdf', url: u } }),
        'file.file.file_url': (u) => ({ type: 'file', file: { filename: 'a.pdf', file_url: u } }),
        'input_file flat url': (u) => ({ type: 'input_file', filename: 'a.pdf', url: u }),
        'input_file flat file_url': (u) => ({ type: 'input_file', filename: 'a.pdf', file_url: u }),
        'file string url': (u) => ({ type: 'file', file: u })
    };
    for (const [name, make] of Object.entries(shapes)) {
        const a = make('https://cdn.example.com/a.png');
        const b = make('https://cdn.example.com/b.png');
        assert.ok(attachmentFromPart(a), `${name}: uploader reads it`);
        const msg = (part) => ({ role: 'user', content: [{ type: 'text', text: 'look' }, part] });
        assert.notEqual(canonMessage(msg(a)), canonMessage(msg(b)), `${name}: fingerprint ignores the attachment`);
        assert.equal(canonMessage(msg(a)), canonMessage(msg(make('https://cdn.example.com/a.png'))), `${name}: unstable`);
    }
});
check('#5 editing an attachment of an earlier turn stops the session from continuing (history_match no more)', () => {
    const store = new SessionStore();
    const img = (u) => ({ role: 'user', content: [{ type: 'text', text: 'what is this?' }, { type: 'image', url: u }] });
    const doc = (u) => ({ role: 'user', content: [{ type: 'text', text: 'summarise' }, { type: 'file', file: { filename: 'r.pdf', file_url: u } }] });
    for (const make of [img, doc]) {
        const first = [make('https://cdn.example.com/old.bin')];
        const p1 = store.plan({ messages: first, clientKey: 'ck' });
        store.commit(p1, { chatId: `chat-${make.name}`, responseId: 'R1', assistantContent: 'it is a cat' });
        const same = [...first, { role: 'assistant', content: 'it is a cat' }, { role: 'user', content: 'and now?' }];
        assert.equal(store.plan({ messages: same, clientKey: 'ck' }).kind, 'continue', `${make.name}: unchanged`);
        const edited = [make('https://cdn.example.com/new.bin'), { role: 'assistant', content: 'it is a cat' }, { role: 'user', content: 'and now?' }];
        assert.equal(store.plan({ messages: edited, clientKey: 'ck' }).kind, 'new', `${make.name}: edited attachment`);
    }
});

console.log(`\nchecks: ${checks}`);
console.log('PASS');
