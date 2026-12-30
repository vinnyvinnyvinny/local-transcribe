import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PyannoteSidecar } from '../src/sidecar/manager.js';
import { freePort, installFakePython, isAlive } from './fake-python.js';

const python = installFakePython();
const cache = join(python.dir, 'pyannote');
process.env['PYANNOTE_CACHE'] = cache;
const spawnedSince = (count: number) => python.spawnedPids().slice(count);

afterEach(() => {
  for (const name of ['FAKE_EXIT', 'FAKE_START_MS', 'FAKE_IGNORE_TERM', 'FAKE_NEVER_DONE']) delete process.env[name];
});
after(() => rmSync(python.dir, { recursive: true, force: true }));

test('a sidecar that exits during startup is reported at once, with its error', async () => {
  process.env['FAKE_EXIT'] = '1';
  const sidecar = new PyannoteSidecar(await freePort(), 'dummy');
  const started = Date.now();
  await assert.rejects(sidecar.ensureReady(), /exit code 1.*model licence not accepted/);
  assert.ok(Date.now() - started < 10_000);
  assert.equal(sidecar.getStatus(), 'error');
});

test('requests during startup share one process', async () => {
  process.env['FAKE_START_MS'] = '700';
  const before = python.spawnedPids().length;
  const sidecar = new PyannoteSidecar(await freePort(), 'dummy');
  await Promise.all([sidecar.ensureReady(), sidecar.ensureReady(), sidecar.ensureReady()]);
  await sidecar.ensureReady();
  assert.equal(spawnedSince(before).length, 1);
  await sidecar.stop();
});

test('stop() ends the process even if it ignores SIGTERM', async () => {
  process.env['FAKE_IGNORE_TERM'] = '1';
  const sidecar = new PyannoteSidecar(await freePort(), 'dummy');
  await sidecar.ensureReady();
  const pid = sidecar.getSidecarPid()!;
  assert.ok(isAlive(pid));
  await sidecar.stop();
  assert.ok(!isAlive(pid));
  assert.equal(sidecar.getStatus(), 'not_setup');
});

test('stopping it ends the work it was doing, and the next job can start it again on the same port', async () => {
  process.env['FAKE_NEVER_DONE'] = '1';
  const sidecar = new PyannoteSidecar(await freePort(), 'dummy');
  await sidecar.ensureReady();
  const working = sidecar.diarize(Buffer.from('x'));
  working.catch(() => {});
  await new Promise(r => setTimeout(r, 100));
  await sidecar.stop();
  await assert.rejects(working);
  delete process.env['FAKE_NEVER_DONE'];
  await sidecar.ensureReady();
  assert.equal((await sidecar.diarize(Buffer.from('x'))).speakers_detected, 0);
  await sidecar.stop();
});

test('a crashed sidecar is restarted on the next request', async () => {
  const sidecar = new PyannoteSidecar(await freePort(), 'dummy');
  await sidecar.ensureReady();
  const first = sidecar.getSidecarPid()!;
  process.kill(first, 'SIGKILL');
  while (sidecar.getStatus() === 'ready') await new Promise(r => setTimeout(r, 10));
  await sidecar.ensureReady();
  assert.notEqual(sidecar.getSidecarPid(), first);
  assert.deepEqual(await sidecar.diarize(Buffer.from('x')), { status: 'ok', segments: [], speakers_detected: 0 });
  await sidecar.stop();
});

test('a missing token is reported as a setup problem', async () => {
  delete process.env['HF_TOKEN'];
  const sidecar = new PyannoteSidecar(await freePort());
  await assert.rejects(sidecar.ensureReady(), /token is missing/);
  assert.equal(sidecar.getStatus(), 'token_missing');
});

test('once set up, it is reported as stopped rather than not set up', async () => {
  const add = (model: string, file: string) => {
    const snapshot = join(cache, `models--pyannote--${model}`, 'snapshots', 'abc123');
    mkdirSync(snapshot, { recursive: true });
    writeFileSync(join(snapshot, file), '');
  };
  const sidecar = new PyannoteSidecar(await freePort(), 'dummy');
  assert.equal(sidecar.getStatus(), 'not_setup');
  add('speaker-diarization-3.1', 'config.yaml');
  add('segmentation-3.0', 'pytorch_model.bin');
  assert.equal(sidecar.getStatus(), 'not_setup', 'a download that did not finish');
  add('wespeaker-voxceleb-resnet34-LM', 'pytorch_model.bin');
  assert.equal(sidecar.getStatus(), 'stopped');
  await sidecar.ensureReady();
  assert.equal(sidecar.getStatus(), 'ready');
  await sidecar.stop();
  assert.equal(sidecar.getStatus(), 'stopped');

  delete process.env['HF_TOKEN'];
  assert.equal(new PyannoteSidecar(await freePort()).getStatus(), 'not_setup', 'it cannot start without a token');
});
