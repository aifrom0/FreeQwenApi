// Offline checks for audit fixes: usage normalization, model mapping coverage,
// and truncated SSE stream detection.
// Also covers R-series regression fixes: R1 (nudge), R3 (429), R4 (history image), R9 (file:// URL).
import './isolate-test-logs.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeUsage } from '../../src/api/usage.js';
import { resolveRequestedModel } from '../../src/api/modelMapping.js';
import { CHAT_MEDIA_MODEL, SSE_COMPLETION_GRACE_MS } from '../../src/config.js';
import { executeApiRequestWithNodeStreaming, resolveFreshChatInput, buildPayloadV2 } from '../../src/api/chat.js';
import { createChatV2 } from '../../src/api/chat.js';
import { hasSseProgress } from '../../src/api/resilience.js';
import { createSsePhaseState, applySseChoicePhase } from '../../src/api/reasoning.js';
import { finalizeParsedToolCalls, toolNames, toolRequiredParams } from '../../src/api/toolCalls.js';
import { attachmentSourceToBuffer, prepareOpenAIImages } from '../../src/api/fileUpload.js';
import { classifySseChunkError, classifyJsonErrorBody, rateLimitMessage } from '../../src/api/upstreamErrors.js';
import { isQuotaLimitDelta } from '../../src/api/quotaLimit.js';
import { forwardAbortToBrowserFetch } from '../../src/api/resilience.js';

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

console.log('Usage normalization & estimation:');
check('normalizes input_tokens/output_tokens from Qwen upstream', () => {
    const u = normalizeUsage({ input_tokens: 585, output_tokens: 12, total_tokens: 597 });
    assert.deepEqual(u, { prompt_tokens: 585, completion_tokens: 12, total_tokens: 597 });
});

check('estimates prompt_tokens and completion_tokens when upstream omits usage', () => {
    const u = normalizeUsage(null, {
        promptText: 'a'.repeat(400),
        completionText: 'b'.repeat(80),
        reasoningText: 'c'.repeat(40)
    });
    assert.equal(u.prompt_tokens, 100);
    assert.equal(u.completion_tokens, 30);
    assert.equal(u.total_tokens, 130);
});

console.log('Model mapping coverage:');
const syncedModels = fs.readFileSync('src/AvailableModels.txt', 'utf8')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'));
check('every model in src/AvailableModels.txt resolves cleanly against the synced list', () => {
    assert.ok(syncedModels.includes('qwen3.5-omni-plus'));
    for (const m of syncedModels) {
        const resolved = resolveRequestedModel(m, 'qwen3.7-plus', syncedModels);
        assert.equal(resolved.model, m, `expected ${m} to resolve, got ${resolved.model}`);
    }
});
check('alias whose canonical model is missing from the synced list is unsupported', () => {
    const resolved = resolveRequestedModel('qwen3-max', 'qwen3.7-plus', syncedModels);
    assert.equal(resolved.model, null);
    assert.equal(resolved.reason, 'alias-not-available');
});
check('a newly synced model is accepted directly', () => {
    const list = [...syncedModels, 'brand-new-synced-model'];
    const resolved = resolveRequestedModel('brand-new-synced-model', 'qwen3.7-plus', list);
    assert.equal(resolved.model, 'brand-new-synced-model');
});
check('alias whose canonical model is in the synced list still resolves', () => {
    const resolved = resolveRequestedModel('qwen-vl', 'qwen3.7-plus', [...syncedModels, 'qwen3-vl-plus']);
    assert.equal(resolved.model, 'qwen3-vl-plus');
});

console.log('Media models use the synced list too (G1):');
check('G1: an empty list falls back to AvailableModels.txt, not the static table', () => {
    const resolved = resolveRequestedModel('qwen3-vl-plus', 'qwen3.7-plus', []);
    assert.equal(resolved.model, null);
    assert.equal(resolved.reason, 'alias-not-available');
});
check('G1: the default media model is in the shipped synced list', () => {
    const shipped = fs.readFileSync(new URL('../../src/AvailableModels.txt', import.meta.url), 'utf8').split(/\r?\n/).map(l => l.trim());
    assert.ok(shipped.includes(CHAT_MEDIA_MODEL), `${CHAT_MEDIA_MODEL} is not synced`);
});
check('G1: unknown model with an empty list is unsupported (no silent fallback)', () => {
    const resolved = resolveRequestedModel('totally-unknown', 'qwen3.7-plus', []);
    assert.equal(resolved.model, null);
    assert.equal(resolved.reason, 'unsupported');
});
check('G1: t2t gate unchanged — qwen3-max still alias-not-available with the file list', () => {
    const resolved = resolveRequestedModel('qwen3-max', 'qwen3.7-plus', syncedModels);
    assert.equal(resolved.model, null);
    assert.equal(resolved.reason, 'alias-not-available');
});

console.log('Stream premature EOF detection:');
{
    const savedFetch = globalThis.fetch;
    let res;
    try {
        const encoder = new TextEncoder();
        const body = new ReadableStream({
            start(controller) {
                controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"partial text","phase":"answer"}}]}\n\n'));
                controller.close();
            }
        });
        globalThis.fetch = async () => new Response(body, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' }
        });
        res = await executeApiRequestWithNodeStreaming(
            'https://example.invalid/api/v2/chat/completions',
            { stream: true, model: 'qwen3.7-plus' },
            'test-token',
            () => {}
        );
    } finally {
        globalThis.fetch = savedFetch;
    }
    check('stream closing without [DONE]/finish_reason/status:finished fails as interrupted', () => {
        assert.equal(res.success, false);
        assert.equal(res.interrupted, true);
        assert.equal(res.hasStreamedChunks, true);
    });
}

{
    const savedFetch = globalThis.fetch;
    let res;
    try {
        const encoder = new TextEncoder();
        const body = new ReadableStream({
            start(controller) {
                controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hello","phase":"answer"}}]}\n\n'));
                controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"","status":"finished","phase":"answer"}}]}\n\n'));
                controller.close();
            }
        });
        globalThis.fetch = async () => new Response(body, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' }
        });
        res = await executeApiRequestWithNodeStreaming(
            'https://example.invalid/api/v2/chat/completions',
            { stream: true, model: 'qwen3.7-plus' },
            'test-token',
            () => {}
        );
    } finally {
        globalThis.fetch = savedFetch;
    }
    check('stream with answer status:finished succeeds', () => {
        assert.equal(res.success, true);
        assert.equal(res.data.choices[0].message.content, 'hello');
    });
}

async function runSseChunks(chunks, { allowedToolNames = null, completionGraceMs } = {}) {
    const savedFetch = globalThis.fetch;
    const streamed = [];
    try {
        const encoder = new TextEncoder();
        const body = new ReadableStream({
            start(controller) {
                for (const c of chunks) controller.enqueue(encoder.encode(c));
                controller.close();
            }
        });
        globalThis.fetch = async () => new Response(body, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' }
        });
        const res = await executeApiRequestWithNodeStreaming(
            'https://example.invalid/api/v2/chat/completions',
            { stream: true, model: 'qwen4-max' },
            'test-token',
            (text) => streamed.push(text),
            null,
            { allowedToolNames, completionGraceMs }
        );
        return { res, streamed: streamed.join('') };
    } finally {
        globalThis.fetch = savedFetch;
    }
}

{
    const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }];
    const allowed = toolNames(tools);
    const required = toolRequiredParams(tools);
    const { res, streamed } = await runSseChunks([
        'data: {"choices":[{"delta":{"phase":"thinking_summary","extra":{"summary_thought":"checking"}}}]}\n\n',
        'data: {"choices":[{"delta":{"phase":"thinking_summary","status":"finished"}}]}\n\n',
        'data: {"choices":[{"delta":{"phase":"answer","content":"Đã xác minh xong, đọc thêm file:"}}]}\n\n',
        'data: {"choices":[{"delta":{"phase":"answer","content":"","status":"finished"}}]}\n\n',
        'data: {"choices":[{"delta":{"phase":"function","function_call":{"name":"code_interpreter","arguments":"{\\"code\\":\\"print(1)\\"}"}}}]}\n\n',
        'data: {"choices":[{"delta":{"phase":"function","status":"finished"}}]}\n\n',
        'data: {"choices":[{"delta":{"phase":"answer","content":"```tool_call\\n{\\"name\\":\\"read_file\\",\\"arguments\\":{\\"path\\":\\"index.js\\"}}\\n```"}}]}\n\n',
        'data: {"choices":[{"delta":{"phase":"answer","content":"","status":"finished"}}]}\n\n'
    ], { allowedToolNames: allowed });
    check('multi-phase answer status:finished -> code_interpreter -> tool_call continues to EOF and parses tool', () => {
        assert.equal(res.success, true);
        assert.deepEqual(res.data.native_tool_dropped, ['undeclared tool: code_interpreter']);
        assert.equal(streamed, res.data.choices[0].message.content);
        const finalized = finalizeParsedToolCalls({
            content: res.data.choices[0].message.content,
            nativeCalls: res.data.native_tool_calls,
            nativeDropped: res.data.native_tool_dropped,
            allowedToolNames: allowed,
            requiredToolParams: required
        });
        assert.equal(finalized.merged.length, 1);
        assert.equal(finalized.merged[0].function.name, 'read_file');
        assert.equal(finalized.cleanText, 'Đã xác minh xong, đọc thêm file:');
    });
}

{
    const { res, streamed } = await runSseChunks([
        'data: {"choices":[{"delta":{"phase":"answer","content":"Part 1."}}]}\n\n',
        'data: {"choices":[{"delta":{"phase":"answer","status":"finished"}}]}\n\n',
        'data: {"choices":[{"delta":{"phase":"function","function_call":{"name":"code_interpreter","arguments":"{}"}},"finish_reason":"tool_calls"}]}\n\n',
        'data: {"choices":[{"delta":{"phase":"answer","content":"Part 2."}}]}\n\n',
        'data: {"choices":[{"delta":{"phase":"answer","status":"finished"}}]}\n\n'
    ]);
    check('mid-turn finish_reason:tool_calls does not truncate subsequent answer phase', () => {
        assert.equal(res.success, true);
        assert.equal(res.data.choices[0].message.content, 'Part 1.\n\nPart 2.');
        assert.equal(streamed, res.data.choices[0].message.content);
    });
}

{
    const { res, streamed } = await runSseChunks([
        'data: {"choices":[{"delta":{"phase":"answer","content":"Part 1."},"finish_reason":"stop"}]}\n\n',
        'data: {"choices":[{"delta":{"phase":"answer","content":"Part 2."}}]}\n\n',
        'data: {"choices":[{"delta":{"phase":"answer","status":"finished"}}]}\n\n'
    ]);
    check('mid-turn finish_reason:stop does not truncate subsequent answer phase', () => {
        assert.equal(res.success, true);
        assert.equal(res.data.choices[0].message.content, 'Part 1.\n\nPart 2.');
        assert.equal(streamed, res.data.choices[0].message.content);
    });
}

{
    const { res, streamed } = await runSseChunks([
        'data: {"choices":[{"delta":{"phase":"answer","content":"Part 1."}}]}\n\n',
        'data: {"choices":[{"delta":{"phase":"thinking","content":"rethinking"}}]}\n\n',
        'data: {"choices":[{"delta":{"phase":"answer","content":"Part 2."}}]}\n\n',
        'data: {"choices":[{"delta":{"phase":"answer","status":"finished"}}]}\n\n'
    ]);
    check('answer -> thinking -> answer without status:finished separates blocks cleanly', () => {
        assert.equal(res.success, true);
        assert.equal(res.data.choices[0].message.content, 'Part 1.\n\nPart 2.');
        assert.equal(streamed, res.data.choices[0].message.content);
    });
}

{
    const { res } = await runSseChunks([
        'data: {"choices":[{"delta":{"phase":"answer","content":"Part 1."}}]}\n\n',
        'data: {"choices":[{"delta":{"phase":"answer","status":"finished"}}]}\n\n',
        'data: {"choices":[{"delta":{"phase":"answer","content":"Part 2 partial"}}]}\n\n'
    ]);
    check('stream dropping in second answer phase after prior status:finished fails as interrupted', () => {
        assert.equal(res.success, false);
        assert.equal(res.interrupted, true);
        assert.equal(res.hasStreamedChunks, true);
    });
}

{
    const allowed = new Set(['read_file']);
    const { res, streamed } = await runSseChunks([
        'data: {"choices":[{"delta":{"function_call":{"name":"read_file","arguments":"{\\"path\\":\\"a.js\\"}"}},"finish_reason":"tool_calls"}]}\n\n'
    ], { allowedToolNames: allowed });
    check('finish_reason:tool_calls followed immediately by EOF still completes', () => {
        assert.equal(res.success, true);
        assert.equal(res.data.native_tool_calls.length, 1);
        assert.equal(res.data.native_tool_calls[0].function.name, 'read_file');
        assert.equal(streamed, res.data.choices[0].message.content);
    });
}

{
    const { res, streamed } = await runSseChunks([
        'data: {"choices":[{"delta":{"phase":"answer","content":"Hi"}}]}\n\n',
        'data: {"choices":[{"delta":{"phase":"answer","content":"","status":"finished"}}]}\n\n',
        'data: {"response_id":"resp-late-usage","usage":{"input_tokens":123,"output_tokens":45,"total_tokens":168}}\n\n'
    ]);
    check('usage and response_id arriving after answer status:finished are preserved', () => {
        assert.equal(res.success, true);
        assert.equal(res.data.choices[0].message.content, 'Hi');
        assert.equal(streamed, res.data.choices[0].message.content);
        assert.equal(res.data.usage.input_tokens, 123);
        assert.equal(res.data.usage.output_tokens, 45);
        assert.equal(res.data.response_id, 'resp-late-usage');
    });
}

{
    const savedFetch = globalThis.fetch;
    let res;
    let pingTimer = null;
    try {
        const encoder = new TextEncoder();
        globalThis.fetch = async (_url, init) => {
            const body = new ReadableStream({
                start(controller) {
                    controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"phase":"answer","content":"Done"}}]}\n\n'));
                    controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"phase":"answer","status":"finished"}}]}\n\n'));
                    pingTimer = setInterval(() => {
                        try { controller.enqueue(encoder.encode(': ping\n\n')); } catch {}
                    }, 20);
                    init?.signal?.addEventListener('abort', () => {
                        clearInterval(pingTimer);
                        try { controller.error(new DOMException('Aborted', 'AbortError')); } catch {}
                    }, { once: true });
                },
                cancel() {
                    clearInterval(pingTimer);
                }
            });
            return new Response(body, {
                status: 200,
                headers: { 'content-type': 'text/event-stream' }
            });
        };
        res = await executeApiRequestWithNodeStreaming(
            'https://example.invalid/api/v2/chat/completions',
            { stream: true, model: 'qwen4-max' },
            'test-token',
            () => {},
            null,
            { completionGraceMs: 120 }
        );
    } finally {
        clearInterval(pingTimer);
        globalThis.fetch = savedFetch;
    }
    check('post-completion grace period closes stream cleanly despite keep-alive : ping frames', () => {
        assert.equal(res.success, true);
        assert.equal(res.graceTimedOut, true);
        assert.equal(res.data.choices[0].message.content, 'Done');
    });
}

check('SSE_COMPLETION_GRACE_MS defaults to 10000ms for multi-phase headroom', () => {
    assert.equal(SSE_COMPLETION_GRACE_MS, 10_000);
});

async function runSseTimedChunks(events, { allowedToolNames = null, completionGraceMs, signal } = {}) {
    const savedFetch = globalThis.fetch;
    const timers = [];
    const streamed = [];
    try {
        const encoder = new TextEncoder();
        globalThis.fetch = async (_url, init) => {
            const body = new ReadableStream({
                start(controller) {
                    for (const ev of events) {
                        const t = setTimeout(() => {
                            try {
                                if (ev.chunk) controller.enqueue(encoder.encode(ev.chunk));
                                if (ev.close) controller.close();
                            } catch {}
                        }, ev.atMs);
                        timers.push(t);
                    }
                    init?.signal?.addEventListener('abort', () => {
                        for (const t of timers) clearTimeout(t);
                        try { controller.error(new DOMException('Aborted', 'AbortError')); } catch {}
                    }, { once: true });
                },
                cancel() {
                    for (const t of timers) clearTimeout(t);
                }
            });
            return new Response(body, {
                status: 200,
                headers: { 'content-type': 'text/event-stream' }
            });
        };
        const res = await executeApiRequestWithNodeStreaming(
            'https://example.invalid/api/v2/chat/completions',
            { stream: true, model: 'qwen4-max' },
            'test-token',
            c => streamed.push(c),
            null,
            { allowedToolNames, completionGraceMs, signal }
        );
        return { res, streamed: streamed.join('') };
    } finally {
        for (const t of timers) clearTimeout(t);
        globalThis.fetch = savedFetch;
    }
}

{
    const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }];
    const allowed = toolNames(tools);
    const required = toolRequiredParams(tools);
    const { res, streamed } = await runSseTimedChunks([
        { atMs: 0, chunk: 'data: {"choices":[{"delta":{"phase":"answer","content":"Let me verify:"}}]}\n\ndata: {"choices":[{"delta":{"phase":"answer","status":"finished"}}]}\n\n' },
        { atMs: 60, chunk: 'data: {"response_id":"resp-rearm"}\n\n' },
        { atMs: 120, chunk: 'data: {"usage":{"input_tokens":50,"output_tokens":10,"total_tokens":60}}\n\n' },
        { atMs: 180, chunk: 'data: {"choices":[{"delta":{"phase":"function","function_call":{"name":"code_interpreter","arguments":"{}"}}}]}\n\n' },
        { atMs: 240, chunk: 'data: {"choices":[{"delta":{"phase":"answer","content":"```tool_call\\n{\\"name\\":\\"read_file\\",\\"arguments\\":{\\"path\\":\\"a.js\\"}}\\n```"}}]}\n\ndata: {"choices":[{"delta":{"phase":"answer","status":"finished"}}]}\n\n', close: true }
    ], { allowedToolNames: allowed, completionGraceMs: 200 });
    check('grace timer resets on each data: frame so total post-completion elapsed > grace keeps multi-phase alive', () => {
        assert.equal(res.success, true);
        assert.equal(res.graceTimedOut, false);
        assert.equal(res.data.response_id, 'resp-rearm');
        assert.equal(res.data.usage.input_tokens, 50);
        assert.deepEqual(res.data.native_tool_dropped, ['undeclared tool: code_interpreter']);
        assert.equal(streamed, res.data.choices[0].message.content);
        const finalized = finalizeParsedToolCalls({
            content: res.data.choices[0].message.content,
            nativeCalls: res.data.native_tool_calls,
            nativeDropped: res.data.native_tool_dropped,
            allowedToolNames: allowed,
            requiredToolParams: required
        });
        assert.equal(finalized.merged.length, 1);
        assert.equal(finalized.merged[0].function.name, 'read_file');
    });
}

{
    const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }];
    const allowed = toolNames(tools);
    const required = toolRequiredParams(tools);
    const { res, streamed } = await runSseTimedChunks([
        { atMs: 0, chunk: 'data: {"choices":[{"delta":{"phase":"answer","content":"Let me check:"}}]}\n\ndata: {"choices":[{"delta":{"phase":"answer","status":"finished"}}]}\n\n' },
        { atMs: 100, chunk: 'data: {"choices":[{"delta":{"phase":"function","function_call":{"name":"code_interpreter","arguments":"{}"}}}]}\n\n' },
        { atMs: 120, chunk: 'data: {"choices":[{"delta":{"phase":"answer","content":"```tool_call\\n{\\"name\\":\\"read_file\\",\\"arguments\\":{\\"path\\":\\"b.js\\"}}\\n```"}}]}\n\ndata: {"choices":[{"delta":{"phase":"answer","status":"finished"}}]}\n\n', close: true }
    ], { allowedToolNames: allowed, completionGraceMs: 250 });
    check('true silence gap shorter than grace keeps multi-phase turn alive', () => {
        assert.equal(res.success, true);
        assert.equal(res.graceTimedOut, false);
        assert.deepEqual(res.data.native_tool_dropped, ['undeclared tool: code_interpreter']);
        assert.equal(streamed, res.data.choices[0].message.content);
        const finalized = finalizeParsedToolCalls({
            content: res.data.choices[0].message.content,
            nativeCalls: res.data.native_tool_calls,
            nativeDropped: res.data.native_tool_dropped,
            allowedToolNames: allowed,
            requiredToolParams: required
        });
        assert.equal(finalized.merged.length, 1);
        assert.equal(finalized.merged[0].function.name, 'read_file');
    });
}

{
    const { res, streamed } = await runSseTimedChunks([
        { atMs: 0, chunk: 'data: {"choices":[{"delta":{"phase":"answer","content":"Prose before gap"}}]}\n\ndata: {"choices":[{"delta":{"phase":"answer","status":"finished"}}]}\n\n' },
        { atMs: 300, chunk: 'data: {"choices":[{"delta":{"phase":"answer","content":"Late second phase"}}]}\n\ndata: {"choices":[{"delta":{"phase":"answer","status":"finished"}}]}\n\n', close: true }
    ], { completionGraceMs: 120 });
    check('true silence gap longer than grace closes cleanly with only pre-gap prose (documented limit)', () => {
        assert.equal(res.success, true);
        assert.equal(res.graceTimedOut, true);
        assert.equal(res.data.choices[0].message.content, 'Prose before gap');
        assert.equal(streamed, 'Prose before gap');
    });
}

{
    const { res, streamed } = await runSseTimedChunks([
        { atMs: 0, chunk: 'data: {"choices":[{"delta":{"phase":"answer","content":"Trailing"}}]}\n\ndata: {"choices":[{"delta":{"phase":"answer","status":"finished"}}]}\n\n' },
        { atMs: 20, chunk: ': ping\n\ndata: {"usage":{"input_tokens":77,"output_tokens":3,"total_tokens":80}}' }
    ], { completionGraceMs: 120 });
    check('grace timeout still flushes valid trailing data: buffer lacking final newline', () => {
        assert.equal(res.success, true);
        assert.equal(res.graceTimedOut, true);
        assert.equal(res.data.choices[0].message.content, 'Trailing');
        assert.equal(streamed, 'Trailing');
        assert.equal(res.data.usage.input_tokens, 77);
    });
}

await checkAsync('forwardAbortToBrowserFetch marks __proxyClientAborted before calling abort()', async () => {
    let sawFlagAtAbort = false;
    const entry = {
        aborted: false,
        abort() {
            sawFlagAtAbort = this.__proxyClientAborted === true;
            this.aborted = true;
        }
    };
    const page = {
        async evaluate(fn, arg) {
            const prev = globalThis.window;
            globalThis.window = { __proxyAborts: { 'req-1': entry } };
            try { return await fn(arg); } finally { globalThis.window = prev; }
        }
    };
    const ac = new AbortController();
    const dispose = forwardAbortToBrowserFetch(page, 'req-1', ac.signal);
    ac.abort();
    await new Promise(r => setTimeout(r, 10));
    dispose();
    assert.equal(entry.aborted, true);
    assert.equal(entry.__proxyClientAborted, true);
    assert.equal(sawFlagAtAbort, true);
});

// ---------------------------------------------------------------------------
// R3: 429 detection — only chunk.code === 'RateLimited' is treated as 429
// ---------------------------------------------------------------------------
console.log('\nR3 regression: narrow 429 detection in SSE stream:');
{
    // Simulate a structured error with code+detail but NOT RateLimited.
    // Before the fix this would cause the stream to set status=429 for any
    // error chunk that had {code, detail}, e.g. FAIL_SYS_USER_VALIDATE.
    const savedFetch = globalThis.fetch;
    let res;
    try {
        const encoder = new TextEncoder();
        const body = new ReadableStream({
            start(controller) {
                // Mimic a Qwen WAF/validation error that is NOT a rate limit.
                controller.enqueue(encoder.encode(
                    'data: {"code":"FAIL_SYS_USER_VALIDATE","detail":"Validation failed"}\n\n'
                ));
                controller.close();
            }
        });
        globalThis.fetch = async () => new Response(body, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' }
        });
        res = await executeApiRequestWithNodeStreaming(
            'https://example.invalid/api/v2/chat/completions',
            { stream: true, model: 'qwen3.7-plus' },
            'test-token',
            () => {}
        );
    } finally {
        globalThis.fetch = savedFetch;
    }
    check('R3: FAIL_SYS_USER_VALIDATE is NOT treated as 429 rate limit', () => {
        // Should NOT be status 429 — it's a different upstream error.
        assert.notEqual(res.status, 429, 'FAIL_SYS_USER_VALIDATE must not produce status=429');
    });

    const savedFetch2 = globalThis.fetch;
    let res2;
    try {
        const encoder = new TextEncoder();
        const body2 = new ReadableStream({
            start(controller) {
                controller.enqueue(encoder.encode(
                    'data: {"code":"RateLimited","detail":"You have exceeded...","num":1}\n\n'
                ));
                controller.close();
            }
        });
        globalThis.fetch = async () => new Response(body2, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' }
        });
        res2 = await executeApiRequestWithNodeStreaming(
            'https://example.invalid/api/v2/chat/completions',
            { stream: true, model: 'qwen3.7-plus' },
            'test-token',
            () => {}
        );
    } finally {
        globalThis.fetch = savedFetch2;
    }
    check('R3: chunk.code=RateLimited IS treated as 429', () => {
        assert.equal(res2.status, 429, 'RateLimited chunk must produce status=429');
    });
}

// ---------------------------------------------------------------------------
// R3b: other structured error codes (ContentFiltered, etc.) surface as 500 immediately
// ---------------------------------------------------------------------------
console.log('\nR3b regression: structured non-RateLimited errors surface as 500 (not retried 4x):');
{
    const savedFetch = globalThis.fetch;
    let res;
    try {
        const encoder = new TextEncoder();
        const body = new ReadableStream({
            start(controller) {
                // ContentFiltered — a structured error that is NOT a rate limit.
                controller.enqueue(encoder.encode(
                    'data: {"code":"ContentFiltered","detail":"Content policy violation"}\n\n'
                ));
                controller.close();
            }
        });
        globalThis.fetch = async () => new Response(body, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' }
        });
        res = await executeApiRequestWithNodeStreaming(
            'https://example.invalid/api/v2/chat/completions',
            { stream: true, model: 'qwen3.7-plus' },
            'test-token',
            () => {}
        );
    } finally {
        globalThis.fetch = savedFetch;
    }
    check('R3b: ContentFiltered chunk.code (non-RateLimited) surfaces as status=500 not 429', () => {
        assert.equal(res.status, 500, 'ContentFiltered must produce status=500 (not 429)');
        assert.ok(res.errorBody && res.errorBody.includes('ContentFiltered'),
            'errorBody must contain the structured error code');
    });
}

// ---------------------------------------------------------------------------
// R9: file:// URL and other unknown schemes must throw, not silently decode
// ---------------------------------------------------------------------------
console.log('\nR9 regression: unsupported URL schemes for attachments:');
await checkAsync('R9: file:// URL throws instead of silently decoding as base64', async () => {
    await assert.rejects(
        () => attachmentSourceToBuffer('file:///home/user/image.png', 'image/png'),
        /Unsupported URL scheme/i,
        'file:// URL must throw with Unsupported URL scheme error'
    );
});

await checkAsync('R9: file:/ (single-slash) URL throws instead of silently decoding as base64', async () => {
    // R7 fix: file:/path (single slash, no //) was not caught by the old regex.
    await assert.rejects(
        () => attachmentSourceToBuffer('file:/home/user/image.png', 'image/png'),
        /Unsupported URL scheme/i,
        'file:/ (single-slash) URL must throw with Unsupported URL scheme error'
    );
});

await checkAsync('R9: ftp:// URL throws instead of silently decoding as base64', async () => {
    await assert.rejects(
        () => attachmentSourceToBuffer('ftp://example.com/image.png', 'image/png'),
        /Unsupported URL scheme/i,
        'ftp:// URL must throw with Unsupported URL scheme error'
    );
});

await checkAsync('R9: data: URL and http:// URL are still accepted (not affected by fix)', async () => {
    // data: URL is handled before the new check, so it should not throw
    // (it will throw for a different reason in test env — no network — but NOT unsupported scheme)
    let threw = false;
    let errMsg = '';
    try {
        await attachmentSourceToBuffer('data:image/png;base64,iVBORw0KGgo=', 'image/png');
    } catch (e) {
        threw = true;
        errMsg = e.message;
    }
    if (threw) {
        assert.ok(!errMsg.includes('Unsupported URL scheme'),
            `data: URL must not throw "Unsupported URL scheme", got: ${errMsg}`);
    }
    // Plain base64 string (no scheme) must still reach the base64 branch
    // A very short valid base64 string — may decode to small buffer
    let threw2 = false;
    let errMsg2 = '';
    try {
        await attachmentSourceToBuffer('aGVsbG8=', 'image/png'); // "hello" in base64
    } catch (e) {
        threw2 = true;
        errMsg2 = e.message;
    }
    if (threw2) {
        assert.ok(!errMsg2.includes('Unsupported URL scheme'),
            `plain base64 must not throw "Unsupported URL scheme", got: ${errMsg2}`);
    }
});

// ---------------------------------------------------------------------------
// R4: 404 image in earlier history turn must NOT fail current request
// ---------------------------------------------------------------------------
console.log('\nR4 regression: 404 image in history degrades to placeholder:');
await checkAsync('R4: history 404 image with includeHistory:true does not error and keeps placeholder', async () => {
    const messages = [
        { role: 'user', content: [{ type: 'text', text: 'earlier' }, { type: 'image_url', image_url: { url: 'https://broken.invalid/old-404.png' } }] },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: [{ type: 'text', text: 'follow-up question' }] }
    ];
    const savedFetch = globalThis.fetch;
    try {
        globalThis.fetch = async () => new Response('Not Found', { status: 404 });
        const res = await prepareOpenAIImages(messages, {
            includeHistory: true,
            tokenObj: { id: 'acc_test', token: 'test-token' }
        });
        assert.equal(res.error, null, `history 404 must not fail the session, got: ${res.error}`);
        assert.ok(String(messages[0].content).includes('[image upload failed]'),
            `history message should contain failure placeholder, got: ${messages[0].content}`);
    } finally {
        globalThis.fetch = savedFetch;
    }
});

// ---------------------------------------------------------------------------
// P4: shared upstream classifiers — Node module vs browser evaluate mirror
// ---------------------------------------------------------------------------
console.log('\nP4: browser-path classifier mirror stays in sync with Node module:');
const quotaContent = "You've reached today's Qwen4-Max limit. Upgrade your membership or switch to another model above to continue.";
let mirror = null;
check('P4: mirror block extracted from chat.js and reconstructs', () => {
    const chatSrc = fs.readFileSync('src/api/chat.js', 'utf8');
    const m = chatSrc.match(/\/\/ --- BEGIN upstream-classifiers mirror ---([\s\S]*?)\/\/ --- END upstream-classifiers mirror ---/);
    assert.ok(m, 'upstream-classifiers mirror markers must exist in chat.js');
    mirror = new Function(`${m[1]}\nreturn { isQuotaDelta, classifyChunkError, classifyJsonError };`)();
    assert.equal(typeof mirror.classifyChunkError, 'function');
    assert.equal(typeof mirror.classifyJsonError, 'function');
    assert.equal(typeof mirror.isQuotaDelta, 'function');
});

const chunkVectors = [
    null,
    {},
    { usage: { total_tokens: 5 } },
    { code: 'RateLimited', detail: 'exceeded', num: 1 },
    { code: 'FAIL_SYS_USER_VALIDATE', detail: 'Validation failed' },
    { code: 'ContentFiltered', detail: 'Content policy violation' },
    { error: 'upstream exploded' },
    { code: 'SomeCode', choices: [{ delta: { content: 'ok' } }] },
    { choices: [{ delta: { content: 'hello', phase: 'answer' } }] },
    { choices: [{ delta: { content: quotaContent, status: 'finished', extra: { update_member: true } } }] },
    { choices: [{ delta: { content: quotaContent, status: 'finished', extra: { update_member: false } } }] },
    { choices: [{ delta: { content: "You've reached today's Qwen4-Max limit. Upgrade your membership.", status: 'finished' } }] },
    { choices: [{ delta: { content: 'Just switch to another model from the dropdown.', status: 'finished' } }] },
    { choices: [{ message: { content: quotaContent, status: 'finished' } }] },
    { choices: [] },
];
check('P4: mirror.classifyChunkError matches classifySseChunkError on all vectors', () => {
    for (const v of chunkVectors) {
        assert.deepEqual(mirror.classifyChunkError(v), classifySseChunkError(v, isQuotaLimitDelta), JSON.stringify(v));
    }
});

const jsonVectors = [
    null,
    {},
    { success: false, data: { code: 'unauthorized', details: '401 Unauthorized' } },
    { success: false, error: 'x' },
    { code: 'RateLimited', num: 2 },
    { data: { code: 'RateLimited', num: 0.5 } },
    { data: { code: 'InternalError' } },
    { data: { error: 'boom' } },
    { success: true, data: { id: 'chat-1' } },
    { choices: [{ delta: { content: quotaContent, status: 'finished', extra: { update_member: true } } }] },
    { choices: [{ message: { content: quotaContent, status: 'finished' } }] },
    { id: 'chatcmpl-1', choices: [{ message: { role: 'assistant', content: 'hi' } }] },
];
check('P4: mirror.classifyJsonError matches classifyJsonErrorBody on all vectors', () => {
    for (const v of jsonVectors) {
        assert.deepEqual(mirror.classifyJsonError(v), classifyJsonErrorBody(v, isQuotaLimitDelta), JSON.stringify(v));
    }
});

const deltaVectors = [
    null,
    undefined,
    {},
    { content: quotaContent, status: 'finished', extra: { update_member: true } },
    { content: quotaContent, status: 'finished', extra: { update_member: false } },
    { content: "You've reached today's Qwen4-Max limit. Upgrade your membership.", status: 'finished' },
    { content: 'Just switch to another model from the dropdown.', status: 'finished' },
    { content: quotaContent, status: 'streaming' },
    { content: 'x'.repeat(400) + quotaContent, status: 'finished' },
    { content: 42, status: 'finished' },
];
check('P4: mirror.isQuotaDelta matches isQuotaLimitDelta on all delta vectors', () => {
    for (const d of deltaVectors) {
        assert.equal(mirror.isQuotaDelta(d), isQuotaLimitDelta(d), JSON.stringify(d));
    }
});

check('P4: browser mirror surfaces ContentFiltered as 500 (not swallowed)', () => {
    assert.deepEqual(mirror.classifyChunkError({ code: 'ContentFiltered', detail: 'x' }), { status: 500 });
});
check('P4: browser mirror surfaces quota delta as 429 quotaLimited', () => {
    const r = mirror.classifyChunkError({ choices: [{ delta: { content: quotaContent, status: 'finished', extra: { update_member: true } } }] });
    assert.deepEqual(r, { status: 429, quotaLimited: true });
});

console.log('\nSSE phase-state mirror stays in sync with Node reasoning helper:');
let phaseMirror = null;
check('sse-phase-state mirror block extracted from chat.js and reconstructs', () => {
    const chatSrc = fs.readFileSync('src/api/chat.js', 'utf8');
    const m = chatSrc.match(/\/\/ --- BEGIN sse-phase-state mirror ---([\s\S]*?)\/\/ --- END sse-phase-state mirror ---/);
    assert.ok(m, 'sse-phase-state mirror markers must exist in chat.js');
    phaseMirror = new Function(`${m[1]}\nreturn { createPhaseState, applyChoicePhase };`)();
    assert.equal(typeof phaseMirror.createPhaseState, 'function');
    assert.equal(typeof phaseMirror.applyChoicePhase, 'function');
});

const ssePhaseSequences = [
    [
        { choice: { delta: { phase: 'answer', content: 'Hello' } }, content: 'Hello' },
        { choice: { delta: { phase: 'answer', content: ' world', status: 'finished' } }, content: ' world' }
    ],
    [
        { choice: { delta: { phase: 'answer', content: 'Prose.' } }, content: 'Prose.' },
        { choice: { delta: { phase: 'answer', status: 'finished' } } },
        { choice: { delta: { phase: 'function', function_call: { name: 'code_interpreter', arguments: '{}' } } }, hasNativeDelta: true },
        { choice: { delta: { phase: 'answer', content: '```tool_call\n{}\n```' } }, content: '```tool_call\n{}\n```' },
        { choice: { delta: { phase: 'answer', status: 'finished' } } }
    ],
    [
        { choice: { delta: { phase: 'answer', content: 'Line 1\n' } }, content: 'Line 1\n' },
        { choice: { delta: { phase: 'answer', status: 'finished' } } },
        { choice: { delta: { phase: 'answer', content: 'Line 2' } }, content: 'Line 2' },
        { choice: { delta: { phase: 'answer', status: 'finished' } } }
    ],
    [
        { choice: { delta: { phase: 'answer', content: 'Part 1.' }, finish_reason: 'stop' }, content: 'Part 1.' },
        { choice: { delta: { phase: 'answer', content: 'Part 2.' } }, content: 'Part 2.' }
    ],
    [
        { choice: { delta: { phase: 'answer', content: 'Part 1.' } }, content: 'Part 1.' },
        { choice: { delta: { phase: 'thinking', content: 'hmm' } }, reasoning: 'hmm' },
        { choice: { delta: { phase: 'answer', content: 'Part 2.' } }, content: 'Part 2.' },
        { choice: { delta: { phase: 'answer', status: 'finished' } } }
    ]
];

check('sse-phase-state mirror matches Node applySseChoicePhase on all sequences', () => {
    for (const seq of ssePhaseSequences) {
        const nodeState = createSsePhaseState();
        const browserState = phaseMirror.createPhaseState();
        let nodeText = '';
        let browserText = '';
        for (const step of seq) {
            nodeText += applySseChoicePhase(nodeState, step.choice, step);
            browserText += phaseMirror.applyChoicePhase(browserState, step.choice, step);
            assert.deepEqual(browserState, nodeState);
        }
        assert.equal(browserText, nodeText);
    }
});

// ---------------------------------------------------------------------------
// P4: 429 cooldown message from RateLimited `num` (hours)
// ---------------------------------------------------------------------------
console.log('\nP4: 429 cooldown message from RateLimited num:');
check('P4: num=1 -> about 1h', () => {
    assert.ok(rateLimitMessage('{"code":"RateLimited","num":1}').includes('1h'));
});
check('P4: num=0.5 -> about 30m', () => {
    assert.ok(rateLimitMessage('{"code":"RateLimited","num":0.5}').includes('30m'));
});
check('P4: nested data.num=2 -> about 2h', () => {
    assert.ok(rateLimitMessage({ data: { num: 2 } }).includes('2h'));
});
check('P4: missing/zero num or non-JSON -> generic wait message', () => {
    assert.ok(rateLimitMessage('{"code":"RateLimited"}').includes('Please wait before retrying'));
    assert.ok(rateLimitMessage('{"code":"RateLimited","num":0}').includes('Please wait before retrying'));
    assert.ok(rateLimitMessage('not json').includes('Please wait before retrying'));
});

// ---------------------------------------------------------------------------
// P4: stream=false and non-SSE JSON error classification (nested shapes)
// ---------------------------------------------------------------------------
console.log('\nP4: stream=false and non-SSE JSON error classification:');
async function runWithJsonResponse(json, payload) {
    const savedFetch = globalThis.fetch;
    try {
        globalThis.fetch = async () => new Response(JSON.stringify(json), {
            status: 200,
            headers: { 'content-type': 'application/json' }
        });
        return await executeApiRequestWithNodeStreaming(
            'https://example.invalid/api/v2/chat/completions',
            payload,
            'test-token',
            () => {}
        );
    } finally {
        globalThis.fetch = savedFetch;
    }
}
await checkAsync('P4: stream=false success:false + data.code surfaces as 500 (was success:true)', async () => {
    const res = await runWithJsonResponse({ success: false, data: { code: 'InternalError' } }, { stream: false, model: 'qwen3.7-plus' });
    assert.equal(res.success, false);
    assert.equal(res.status, 500);
});
await checkAsync('P4: stream=false nested data.code=RateLimited -> 429', async () => {
    const res = await runWithJsonResponse({ data: { code: 'RateLimited', num: 1 } }, { stream: false, model: 'qwen3.7-plus' });
    assert.equal(res.status, 429);
});
await checkAsync('P4: stream=false top-level RateLimited -> 429 (unchanged)', async () => {
    const res = await runWithJsonResponse({ code: 'RateLimited', num: 2 }, { stream: false, model: 'qwen3.7-plus' });
    assert.equal(res.status, 429);
});
await checkAsync('P4: stream=false quota delta -> 429 quotaLimited', async () => {
    const res = await runWithJsonResponse({ choices: [{ delta: { content: quotaContent, status: 'finished', extra: { update_member: true } } }] }, { stream: false, model: 'qwen3.7-plus' });
    assert.equal(res.status, 429);
    assert.equal(res.quotaLimited, true);
});
await checkAsync('P4: non-SSE 200 with nested data.code error -> 500', async () => {
    const res = await runWithJsonResponse({ data: { code: 'SomethingWrong' } }, { stream: true, model: 'qwen3.7-plus' });
    assert.equal(res.success, false);
    assert.equal(res.status, 500);
});

// ---------------------------------------------------------------------------
// Fresh-chat systemMessage forwarding + chat.js handleApiError wiring
// ---------------------------------------------------------------------------
console.log('\nFresh-chat systemMessage forwarding & chat.js wiring:');
await checkAsync('resolveFreshChatInput forwards rebuilt systemMessage across first and second retries', async () => {
    const first = await resolveFreshChatInput(
        {
            prepareFreshChat: async () => ({
                message: 'rebuilt user turn',
                systemMessage: 'rebuilt system prompt',
                files: [{ id: 'f1' }],
                tokenObj: { token: 't1' }
            })
        },
        'orig user',
        []
    );
    assert.equal(first.message, 'rebuilt user turn');
    assert.equal(first.systemMessage, 'rebuilt system prompt');
    assert.equal(first.options.freshSystemMessage, 'rebuilt system prompt');

    const second = await resolveFreshChatInput(first.options, 'orig user', first.files);
    assert.equal(second.message, 'rebuilt user turn');
    assert.equal(second.systemMessage, 'rebuilt system prompt');
});

await checkAsync('resolveFreshChatInput forwards explicit systemMessage=null across retries (clears old system)', async () => {
    const first = await resolveFreshChatInput(
        { prepareFreshChat: async () => ({ message: 'm', systemMessage: null, files: [] }) },
        'orig',
        []
    );
    assert.equal(first.systemMessage, null);
    assert.equal(first.options.freshSystemMessage, null);

    const second = await resolveFreshChatInput(first.options, 'orig', first.files);
    assert.equal(second.systemMessage, null);
});

check('chat.js handleApiError forwards input.systemMessage and preserves normalized array for routes.js (wiring)', () => {
    const chatSrc = fs.readFileSync(new URL('../../src/api/chat.js', import.meta.url), 'utf8');
    assert.ok(chatSrc.includes('input.systemMessage !== undefined ? input.systemMessage : systemMessage'));
    assert.ok(chatSrc.includes('sendMessage(input.message, model, null, null, input.files, tools, toolChoice, nextSystemMessage'));
    assert.ok(chatSrc.includes('response.data.tool_calls_normalized = finalized.merged'));

    const nodeStart = chatSrc.indexOf('export async function executeApiRequestWithNodeStreaming(');
    const nodeEnd = chatSrc.indexOf('export function loadBaxiaHeaders(');
    const browserStart = chatSrc.indexOf('async function executeApiRequest(');
    const browserEnd = chatSrc.indexOf('export async function resolveFreshChatInput(');
    assert.ok(nodeStart !== -1 && nodeEnd > nodeStart);
    assert.ok(browserStart !== -1 && browserEnd > browserStart);
    const nodeSrc = chatSrc.slice(nodeStart, nodeEnd);
    const browserSrc = chatSrc.slice(browserStart, browserEnd);

    const graceStart = nodeSrc.indexOf('const syncGraceTimer');
    const graceEnd = nodeSrc.indexOf('const onClientAbort');
    assert.ok(graceStart !== -1 && graceEnd > graceStart);
    const nodeGraceBlock = nodeSrc.slice(graceStart, graceEnd);
    assert.ok(nodeGraceBlock.includes('clearTimeout(idleTimer);'));
    assert.ok(nodeGraceBlock.includes('idleTimer = null;'));

    for (const [label, slice] of [['Node', nodeSrc], ['browser', browserSrc]]) {
        assert.ok(slice.includes('if (!phaseState.finished && !phaseState.sawCompletion)'), `${label} missing EOF guard`);
        assert.ok(slice.includes('if (!phaseState.finished && buffer.trim())'), `${label} missing trailing buffer flush`);
        assert.ok(slice.includes('const sawDataFrame = lines.some'), `${label} missing sawDataFrame check`);
        assert.ok(slice.includes('if (sawDataFrame) {'), `${label} missing re-arm branch`);
        assert.ok(slice.includes('graceTimedOut,'), `${label} missing graceTimedOut in return`);
    }
    assert.ok(nodeSrc.includes('if (!(graceTimedOut && phaseState.sawCompletion) || options.signal?.aborted)'));
    assert.ok(browserSrc.includes('if (!(graceTimedOut && phaseState.sawCompletion) || abortCtl.__proxyClientAborted) throw readErr;'));
    assert.ok(browserSrc.includes(': 10_000;'));
});

check('every verify-*.mjs importing logger-backed modules imports isolate-test-logs.mjs first', () => {
    const dir = new URL('.', import.meta.url);
    const loggerImportRe = /\bimport(?:\s+[^;'"]*\bfrom\s+|\s*\(\s*)['"][^'"]*src\/(?:api\/(?:chat|chatHistory|fileUpload|imageGeneration|routes|sessionSync)\.js|browser\/|logger\/)/;
    const isolateImportRe = /\bimport\s+['"]\.\/isolate-test-logs\.mjs['"]\s*;/;
    for (const f of fs.readdirSync(dir).filter(n => /^verify-.*\.mjs$/.test(n))) {
        const src = fs.readFileSync(new URL(f, dir), 'utf8');
        const loggerMatch = loggerImportRe.exec(src);
        if (!loggerMatch) continue;
        const isoMatch = isolateImportRe.exec(src);
        assert.ok(isoMatch, `${f} loads logger-backed module without importing ./isolate-test-logs.mjs`);
        assert.ok(isoMatch.index < loggerMatch.index, `${f} must import ./isolate-test-logs.mjs BEFORE any logger-backed import`);
    }
});

await checkAsync('resolveFreshChatInput forwards historyMessage and historyFiles across both prepareFreshChat and passthrough retries', async () => {
    const rebuilt = await resolveFreshChatInput(
        {
            prepareFreshChat: async () => ({
                message: 'current-turn',
                historyMessage: 'prior-turns',
                historyFiles: [{ id: 'hf1' }],
                systemMessage: 'sys',
                files: [{ id: 'cf1' }]
            })
        },
        'orig',
        []
    );
    assert.equal(rebuilt.message, 'current-turn');
    assert.equal(rebuilt.historyMessage, 'prior-turns');
    assert.deepEqual(rebuilt.historyFiles, [{ id: 'hf1' }]);
    assert.deepEqual(rebuilt.files, [{ id: 'cf1' }]);

    const second = await resolveFreshChatInput(rebuilt.options, rebuilt.message, rebuilt.files);
    assert.equal(second.historyMessage, 'prior-turns');
    assert.deepEqual(second.historyFiles, [{ id: 'hf1' }]);

    const passthrough = await resolveFreshChatInput(
        { historyMessage: 'hist-direct', historyFiles: [{ id: 'hf2' }] },
        'cur-direct',
        [{ id: 'cf2' }]
    );
    assert.equal(passthrough.historyMessage, 'hist-direct');
    assert.deepEqual(passthrough.historyFiles, [{ id: 'hf2' }]);
});

check('buildPayloadV2 emits [historyNode, currentNode] for parentId=null, reuses prebuilt historyNode fid, and collapses for non-null parentId', () => {
    const hf = { id: 'hist-file' };
    const cf = { id: 'cur-file' };
    const p1 = buildPayloadV2('cur text', 'qwen3.7-plus', 'chat-1', null, [cf], 'sys', null, null, 't2t', null, null, false, { message: 'hist text', files: [hf] });
    assert.equal(p1.messages.length, 2);
    assert.equal(p1.messages[0].role, 'user');
    assert.equal(p1.messages[0].content, 'hist text');
    assert.deepEqual(p1.messages[0].files, [hf]);
    assert.equal(p1.messages[1].content, 'cur text');
    assert.deepEqual(p1.messages[1].files, [cf]);

    // Prebuilt historyNode passed on retry keeps the exact same fid.
    const prebuilt = p1.messages[0];
    const pRetry = buildPayloadV2('nudge text', 'qwen3.7-plus', 'chat-1', null, [cf], 'nudge sys', null, null, 't2t', null, null, false, prebuilt);
    assert.equal(pRetry.messages.length, 2);
    assert.equal(pRetry.messages[0], prebuilt);
    assert.equal(pRetry.messages[0].fid, prebuilt.fid);
    assert.equal(pRetry.messages[1].content, 'nudge text');

    // Non-null parentId collapses back to a single message.
    const pChild = buildPayloadV2('cur text', 'qwen3.7-plus', 'chat-1', 'resp-prev', [cf], 'sys', null, null, 't2t', null, null, false, prebuilt);
    assert.equal(pChild.messages.length, 1);
    assert.equal(pChild.messages[0].content, 'cur text');
});

check('chat.js & routes.js wire 2-message split safely for new/stateless chats only', () => {
    const chatSrc = fs.readFileSync(new URL('../../src/api/chat.js', import.meta.url), 'utf8');
    const routesSrc = fs.readFileSync(new URL('../../src/api/routes.js', import.meta.url), 'utf8');
    assert.ok(chatSrc.includes('export function buildUserMessageNode('));
    assert.ok(chatSrc.includes('if (rawHistoryMessage && parentId)'));
    assert.ok(chatSrc.includes('buildPayloadV2(retryMessage, model, chatId, parentId, effectiveFiles, retrySystem, tools, toolChoice, chatType, size, reasoningMode, hasDeclaredTools, historyNode)'));
    assert.ok(routesSrc.includes('Boolean(SPLIT_HISTORY_USER_MESSAGE && isNewQwenChat && !effectiveParentId)'));
    assert.ok(routesSrc.includes("toolFormat: 'text'"));
});

console.log('Idle deadline moves only on real SSE data (keep-alive pings must not hold a stalled stream open):');
function timedSseFetch(steps, { closeAtEnd = true } = {}) {
    const encoder = new TextEncoder();
    return async (_url, init) => new Response(new ReadableStream({
        start(controller) {
            const timers = [];
            let at = 0;
            for (const [gap, text] of steps) {
                at += gap;
                timers.push(setTimeout(() => { try { controller.enqueue(encoder.encode(text)); } catch { /* closed */ } }, at));
            }
            if (closeAtEnd) timers.push(setTimeout(() => { try { controller.close(); } catch { /* closed */ } }, at + 5));
            init?.signal?.addEventListener('abort', () => {
                timers.forEach(clearTimeout);
                try { controller.error(new DOMException('aborted', 'AbortError')); } catch { /* closed */ }
            }, { once: true });
        }
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
async function runTimedSse(steps, idleTimeoutMs, opts) {
    const savedFetch = globalThis.fetch;
    const started = Date.now();
    try {
        globalThis.fetch = timedSseFetch(steps, opts);
        const res = await executeApiRequestWithNodeStreaming(
            'https://example.invalid/api/v2/chat/completions',
            { stream: true, model: 'qwen3.7-plus' },
            'test-token',
            () => {},
            null,
            { idleTimeoutMs }
        );
        return { res, elapsed: Date.now() - started };
    } finally {
        globalThis.fetch = savedFetch;
    }
}
const IDLE_FIRST = 'data: {"response.created":{"chat_id":"c","response_id":"r"}}\n\n';
const IDLE_FRAME = (text) => `data: {"choices":[{"delta":{"content":${JSON.stringify(text)},"phase":"answer"}}]}\n\n`;
const IDLE_DONE = 'data: {"choices":[{"delta":{"content":"","status":"finished","phase":"answer"}}]}\n\n';
{
    const pings = Array.from({ length: 40 }, () => [10, ': ping\n\n']);
    const { res, elapsed } = await runTimedSse([[0, IDLE_FIRST], ...pings], 80);
    check('a stream that only sends `: ping` after the first frame times out at the idle deadline', () => {
        assert.equal(res.success, false);
        assert.match(String(res.error), /no data from Qwen for 80ms/);
        assert.ok(elapsed < 350, `took ${elapsed}ms: pings kept the deadline alive`);
    });
}
{
    const steps = [[0, IDLE_FIRST], [30, IDLE_FRAME('a')], [10, ': ping\n\n'], [30, IDLE_FRAME('b')], [10, '\n'], [30, IDLE_FRAME('c')], [30, IDLE_DONE]];
    const { res } = await runTimedSse(steps, 80);
    check('real data frames keep re-arming the deadline across a stream longer than it', () => {
        assert.equal(res.success, true);
        assert.equal(res.data.choices[0].message.content, 'abc');
    });
}
{
    // gaps are measured between chunks that carry data: a lone '\n' terminator does not count, so keep it close
    const steps = [[0, IDLE_FIRST], [40, 'data: {"choices":[{"delta":{"content":"he'], [40, 'llo","phase":"answer"}}]}\n'], [5, '\n'], [40, IDLE_DONE]];
    const { res } = await runTimedSse(steps, 120);
    check('the tail of a data line split across chunks counts as progress', () => {
        assert.equal(res.success, true);
        assert.equal(res.data.choices[0].message.content, 'hello');
    });
}
check('hasSseProgress: pings, blank lines and stray fields are not progress; data lines (also split, also a char cut in two) are', () => {
    assert.equal(hasSseProgress(': ping\n\n'), false);
    assert.equal(hasSseProgress('\n\n'), false);
    assert.equal(hasSseProgress(': pi', ''), false);
    assert.equal(hasSseProgress('ng\n\n', ': pi'), false);
    assert.equal(hasSseProgress('data: {"a":1}\n\n'), true);
    assert.equal(hasSseProgress('llo"}\n', 'data: {"a":"he'), true);
    assert.equal(hasSseProgress('event: message\n'), false);
    assert.equal(hasSseProgress('', 'data: {"a":"'), true);
});

console.log('verify-parser exit codes:');
check('verify-parser SKIPs without a capture, fails when the answer parses to nothing, passes on a parsed answer', () => {
    const script = fileURLToPath(new URL('./verify-parser.mjs', import.meta.url));
    const run = (capture) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-parser-'));
        try {
            if (capture !== null) {
                fs.mkdirSync(path.join(dir, 'session'));
                fs.writeFileSync(path.join(dir, 'session', 'ui-full-capture.json'), JSON.stringify(capture));
            }
            try {
                const out = execFileSync(process.execPath, [script], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
                return { code: 0, out };
            } catch (e) {
                return { code: e.status, out: `${e.stdout || ''}${e.stderr || ''}` };
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
        }
    };
    const frame = (o) => `data: ${JSON.stringify(o)}\n\n`;
    const url = 'https://chat.qwen.ai/api/v2/chat/completions';
    const good = [{ url, responseBody: frame({ choices: [{ delta: { content: 'hello again UI answer', phase: 'answer' } }] })
        + frame({ choices: [{ delta: { content: '', status: 'finished' }, finish_reason: 'stop' }] }) }];
    const empty = [{ url, responseBody: 'data: [DONE]\n\n' }];
    const blank = [{ url, responseBody: frame({ choices: [{ delta: { content: ' ', status: 'finished' }, finish_reason: 'stop' }] }) }];
    const skipped = run(null);
    assert.equal(skipped.code, 0);
    assert.match(skipped.out, /SKIP/);
    const passed = run(good);
    assert.equal(passed.code, 0, passed.out);
    assert.match(passed.out, /PASS/);
    const failed = run(empty);
    assert.equal(failed.code, 1, failed.out);
    assert.match(failed.out, /FAIL/);
    const blankOnly = run(blank);   // only the finishing frame was parsed: a regression, not an answer
    assert.equal(blankOnly.code, 1, blankOnly.out);
});

console.log('Stop before a create-chat attempt:');
{
    const startedAt = Date.now();
    const stopped = await createChatV2('qwen3.7-plus', 'New chat', 0, 't2t', null, false, false, { signal: AbortSignal.abort() });
    check('createChatV2 returns an abort at once for a client that already pressed Stop (no browser, no POST, no retry)', () => {
        assert.equal(stopped.aborted, true);
        assert.equal(stopped.error, 'Client disconnected');
        assert.ok(Date.now() - startedAt < 500, 'it should not touch the browser or wait for a retry delay');
    });
}

const TOTAL_NEW = 2 + 4 + 16 + 2 + 1 + 4 + 1 + 6 + 2 + 4 + 5 + 4 + 4 + 3 + 4 + 1 + 1; // usage, models, EOF+multiphase+grace+rearm+silence+gap-limit+usage+abort-flag, R3, R3b, R9, R4, P4-mirror, sse-phase-mirror, P4-429-msg, P4-json, G1-media, fresh-chat-system+log-isolation, split-history payload + wiring
console.log(`\nchecks: ${checks}`);
console.log(checks === TOTAL_NEW ? 'PASS' : `FAIL (expected ${TOTAL_NEW}, got ${checks})`);
process.exit(checks === TOTAL_NEW ? 0 : 1);
