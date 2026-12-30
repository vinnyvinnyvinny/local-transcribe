import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Puts a fake `python3` first on PATH that stands in for the sidecar script, so their process
 * handling can be tested without the real models. Behaviour is set with environment variables:
 *   FAKE_EXIT=1          print an error and exit at once
 *   FAKE_START_MS=500    take this long to become healthy
 *   FAKE_IGNORE_TERM=1   ignore SIGTERM
 *   FAKE_NEVER_DONE=1    accept audio, but never answer
 */
export function installFakePython() {
  const dir = mkdtempSync(join(tmpdir(), 'fake-python-'));
  const log = join(dir, 'spawned.log');
  writeFileSync(log, '');
  writeFileSync(join(dir, 'python3'), `#!${process.execPath}
const { appendFileSync } = require('fs');
if (process.argv.includes('--version')) process.exit(0);
appendFileSync(${JSON.stringify(log)}, process.pid + '\\n');
if (process.env.FAKE_EXIT) { console.error('Traceback\\nmodel licence not accepted'); process.exit(1); }
if (process.env.FAKE_IGNORE_TERM) process.on('SIGTERM', () => {});
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
setTimeout(() => require('http').createServer((req, res) => {
  req.resume();
  if (process.env.FAKE_NEVER_DONE && req.method === 'POST') return;
  req.on('end', () => res.end(JSON.stringify({ status: 'ok', segments: [], speakers_detected: 0 })));
}).listen(port, '127.0.0.1'), Number(process.env.FAKE_START_MS ?? 0));
`);
  chmodSync(join(dir, 'python3'), 0o755);
  process.env['PATH'] = `${dir}:${process.env['PATH']}`;
  return { dir, spawnedPids: () => readFileSync(log, 'utf-8').split('\n').filter(Boolean).map(Number) };
}

export function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export function freePort(): Promise<number> {
  return new Promise(resolve => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}
