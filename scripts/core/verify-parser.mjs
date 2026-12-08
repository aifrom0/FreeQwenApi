// Offline check of the exact SSE accumulation logic against a real captured
// Qwen response. No network calls.
import fs from 'node:fs';

const CAPTURE_PATH = 'session/ui-full-capture.json';
if (!fs.existsSync(CAPTURE_PATH)) {
    // session/ is gitignored, so a clean checkout has no capture. That is not a parser failure.
    console.log(`SKIP: ${CAPTURE_PATH} not found (create it with scripts/core/capture-ui-full.mjs against a logged-in Chrome)`);
    process.exit(0);
}
const captured = JSON.parse(fs.readFileSync(CAPTURE_PATH, 'utf8'))
    .find(r => r.url.includes('chat/completions'));
if (!captured) throw new Error('No captured completions response');

let fullContent = '';
let finished = false;
for (const line of String(captured.responseBody).split(/\r?\n/)) {
    if (finished) break;
    if (!line.trim() || !line.startsWith('data: ')) continue;
    const jsonStr = line.substring(6).trim();
    if (!jsonStr || jsonStr === '[DONE]') continue;
    let chunk;
    try { chunk = JSON.parse(jsonStr); } catch { continue; }
    if (chunk.choices && chunk.choices[0]) {
        const choice = chunk.choices[0];
        const delta = choice.delta || choice.message;
        const phase = delta?.phase;
        const isThinking = phase === 'thinking_summary' || phase === 'thinking';
        const content = delta && (delta.content ?? delta.text ?? delta.output_text);
        if (!isThinking) {
            if (typeof content === 'string') fullContent += content;
            else if (Array.isArray(content)) fullContent += content.map(p => typeof p === 'string' ? p : (p?.text ?? p?.content ?? '')).join('');
            else if (content && typeof content === 'object') fullContent += String(content.text ?? content.content ?? '');
        }
        if (choice.finish_reason) finished = true;
    }
}

const EXPECTED = 'hello again UI answer';
console.log('EXPECTED:', EXPECTED);
console.log('GOT     :', JSON.stringify(fullContent));
// The capture is whatever was typed into the UI when it was recorded, so a different answer is only a warning;
// an answer that parses to nothing is the regression this script exists to catch and must fail the run.
if (fullContent.trim() !== EXPECTED) console.log('WARN: parsed text differs from EXPECTED (capture recorded with another prompt?)');
const parsedOk = fullContent.trim().length > 0;   // Qwen's finishing frame is {"content":" "}: blank is not an answer
console.log(parsedOk ? 'PASS' : 'FAIL');
process.exit(parsedOk ? 0 : 1);
