import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const child = spawn(process.execPath, ['server/index.js'], {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    NODE_ENV: 'development',
    ROVVA_DB_MODE: 'json',
    ROVVA_DEV_AUTH: '1',
    ROVVA_DEV_STORE: path.join(os.tmpdir(), `rovva-local-demo-${randomUUID()}.json`),
    ROVVA_SERVER_PORT: '8790',
    ROVVA_ODDS_MODE: 'mock',
    ROVVA_SIMULATION: '',
    ROVVA_PAYMENT_SIMULATOR: '',
  },
});
console.log('Rovva demo backend: http://127.0.0.1:8790/health (isolated fake-money JSON store)');
child.on('error', (error) => { console.error(error.message); process.exitCode = 1; });
child.on('exit', (code) => { process.exitCode = code || 0; });
process.on('SIGINT', () => child.kill('SIGINT'));
process.on('SIGTERM', () => child.kill('SIGTERM'));
