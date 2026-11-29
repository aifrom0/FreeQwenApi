// Offline checks for 401 recovery decisions. No browser or network needed.
import assert from 'node:assert/strict';
import {
    isUnauthorizedResult,
    isUsableRefreshedToken,
    pickProxyOwnedQwenPage,
    createSingleflight,
    TOKEN_NATURAL_ROTATION_WAIT_MS,
    TOKEN_FORCE_RELOAD_POLL_MS
} from '../../src/api/authRecovery.js';

let checks = 0;
async function check(name, fn) {
    await fn();
    checks++;
    console.log(`  ok - ${name}`);
}

const now = Date.now();
const jwt = (expSec) => {
    const header = Buffer.from('{"alg":"none"}').toString('base64url');
    const payload = Buffer.from(JSON.stringify({ id: 'acc_test', exp: expSec })).toString('base64url');
    return `${header}.${payload}.sig`;
};
const expired = jwt(Math.floor((now - 60_000) / 1000));
const fresh = jwt(Math.floor((now + 15 * 60_000) / 1000));
const almostExpired = jwt(Math.floor((now + 10_000) / 1000));

async function main() {
    console.log('401 detection:');
    await check('HTTP 401 is unauthorized', () => {
        assert.equal(isUnauthorizedResult({ status: 401 }), true);
    });
    await check('HTTP 200 with unauthorized body is unauthorized', () => {
        assert.equal(isUnauthorizedResult({ data: { code: 'unauthorized', details: '401 Unauthorized' } }), true);
    });
    await check('successful body is not unauthorized', () => {
        assert.equal(isUnauthorizedResult({ status: 200, data: { success: true } }), false);
    });

    console.log('Refreshed token selection:');
    await check('fresh token differing from failed token is usable', () => {
        assert.equal(isUsableRefreshedToken(fresh, expired, now), true);
    });
    await check('expired token is rejected even when different', () => {
        assert.equal(isUsableRefreshedToken(expired, fresh, now), false);
    });
    await check('the exact rejected token is never retried', () => {
        assert.equal(isUsableRefreshedToken(fresh, fresh, now), false);
    });
    await check('token expiring within skew is rejected', () => {
        assert.equal(isUsableRefreshedToken(almostExpired, expired, now), false);
    });

    console.log('Proxy-owned page selection:');
    const userTab = { url: () => 'https://chat.qwen.ai/c/human', isClosed: () => false };
    const baseTab = { url: () => 'https://chat.qwen.ai/', isClosed: () => false };
    const poolTab = { url: () => 'https://chat.qwen.ai/c/proxy', isClosed: () => false };
    const closedTab = { url: () => 'https://chat.qwen.ai/c/closed', isClosed: () => true };
    await check('prefers pooled proxy tab over base and human tab', () => {
        assert.equal(pickProxyOwnedQwenPage([userTab, baseTab, poolTab], baseTab, [poolTab]), poolTab);
    });
    await check('never picks the human tab', () => {
        assert.equal(pickProxyOwnedQwenPage([userTab], baseTab, [poolTab]), null);
    });
    await check('skips closed tabs', () => {
        assert.equal(pickProxyOwnedQwenPage([closedTab, baseTab], baseTab, [poolTab]), baseTab);
    });

    console.log('Token recovery timing/singleflight:');
    await check('natural wait is short, forced reload poll is generous', () => {
        assert.equal(TOKEN_NATURAL_ROTATION_WAIT_MS, 3_000);
        assert.ok(TOKEN_FORCE_RELOAD_POLL_MS >= 60_000, `forced poll too short: ${TOKEN_FORCE_RELOAD_POLL_MS}`);
    });
    await check('singleflight coalesces concurrent calls into one execution', async () => {
        const run = createSingleflight();
        let runs = 0;
        let release;
        const gate = new Promise(r => { release = r; });
        const task = async () => { runs++; await gate; return 'tok'; };
        const p1 = run(task);
        const p2 = run(task);
        const p3 = run(task);
        release();
        const results = await Promise.all([p1, p2, p3]);
        assert.deepEqual(results, ['tok', 'tok', 'tok']);
        assert.equal(runs, 1);
    });
    await check('singleflight releases after resolve so next call runs', async () => {
        const run = createSingleflight();
        let runs = 0;
        const a = await run(async () => { runs++; return 'a'; });
        const b = await run(async () => { runs++; return 'b'; });
        assert.deepEqual([a, b, runs], ['a', 'b', 2]);
    });
    await check('singleflight releases after reject so next call runs', async () => {
        const run = createSingleflight();
        await assert.rejects(run(async () => { throw new Error('boom'); }), /boom/);
        const v = await run(async () => 'ok');
        assert.equal(v, 'ok');
    });

    const TOTAL = 3 + 4 + 3 + 4;
    console.log(`\nchecks: ${checks}`);
    console.log(checks === TOTAL ? 'PASS' : `FAIL (expected ${TOTAL} checks, got ${checks})`);
    process.exit(checks === TOTAL ? 0 : 1);
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
