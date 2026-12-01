// Offline checks for the UX findings patch (gotchas #53-#57).
// Pure helpers only: no browser, no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    isContextOverflowError,
    errorResponseStatus,
    errorTypeForResult,
    errorCodeForResult,
    nonStreamErrorBody
} from '../../src/api/resilience.js';
import { softNudgeAllowed } from '../../src/api/toolCalls.js';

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

const TOTAL = 6 + 8 + 1;
console.log(`\nchecks: ${checks}`);
console.log(checks === TOTAL ? 'PASS' : `FAIL (expected ${TOTAL} checks, got ${checks})`);
process.exit(checks === TOTAL ? 0 : 1);
