// Redirect Winston file logs during offline verify runs so test warnings/errors
// never pollute the live proxy's logs/ directory unless caller set LOGS_DIR.
import os from 'node:os';
import path from 'node:path';

if (!process.env.LOGS_DIR) {
    process.env.LOGS_DIR = path.join(os.tmpdir(), 'freeqwenapi-test-logs');
}
