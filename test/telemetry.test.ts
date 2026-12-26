import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SpeechProcess } from '../src/backends/speech-process.js';

// ONNX Runtime reads ORT_DISABLE_TELEMETRY once, so it must be set before each process loads it.
const dir = mkdtempSync(join(tmpdir(), 'transcribe-telemetry-'));
const log = join(dir, 'log');
const notAFolder = join(dir, 'file'); // makes a download fail before it reaches the network
writeFileSync(notAFolder, '');
after(() => rmSync(dir, { recursive: true, force: true }));

delete process.env['ORT_DISABLE_TELEMETRY'];
process.env['TELEMETRY_LOG'] = log;
process.env['NODE_OPTIONS'] = `--import ${new URL('./fixtures/record-telemetry.mjs', import.meta.url).href}`;

beforeEach(() => writeFileSync(log, ''));
const recorded = () => readFileSync(log, 'utf8');

test('telemetry is off when transcribing', async () => {
  await assert.rejects(new SpeechProcess().transcribe(Buffer.from('not audio'), { model: 'whisper-tiny' }), /could not be read as audio/);
  assert.equal(recorded(), '1\n');
});

test('telemetry is off when the service downloads a model', async () => {
  await assert.rejects(new SpeechProcess().pullModel('whisper-tiny', notAFolder), /could not be saved/);
  assert.equal(recorded(), '1\n');
});

test('telemetry is off in the pull command', () => {
  const { stdout, stderr } = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'pull', 'whisper-tiny'], {
    env: { ...process.env, HOME: dir, USERPROFILE: dir, WHISPER_CACHE_DIR: notAFolder }, encoding: 'utf8',
  });
  assert.match(stdout + stderr, /could not be saved/);
  assert.equal(recorded(), '1\n');
});
