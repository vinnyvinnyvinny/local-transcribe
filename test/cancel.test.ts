import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { createServer as CreateServer } from '../src/server.js';

// Reading the audio never finishes here, so that a job goes on until something stops it.
const home = mkdtempSync(join(tmpdir(), 'transcribe-cancel-'));
const started = join(home, 'started.log');
let server: ReturnType<typeof CreateServer>;
let url: string;

before(async () => {
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
  process.env['WHISPER_CACHE_DIR'] = join(home, 'models');
  process.env['FFMPEG_BIN'] = join(home, 'ffmpeg');
  writeFileSync(started, '');
  writeFileSync(join(home, 'ffmpeg'), `#!/bin/sh\necho x >> '${started}'\nexec sleep 20\n`);
  chmodSync(join(home, 'ffmpeg'), 0o755);
  const model = join(home, 'models', 'onnx-community', 'whisper-tiny_timestamped', 'onnx');
  mkdirSync(model, { recursive: true });
  for (const name of ['encoder_model.onnx', 'decoder_model.onnx']) writeFileSync(join(model, name), '');
  const { createServer } = await import('../src/server.js');
  server = createServer({ maxHeldBytes: 1000 });
  await server.listen({ port: 0, host: '127.0.0.1' });
  url = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
});

after(async () => {
  await server.close();
  rmSync(home, { recursive: true, force: true });
});

function send(path: string, bytes: number) {
  const form = new FormData();
  form.append('model', 'whisper-1');
  form.append('file', new Blob([new Uint8Array(bytes)]), 'audio.wav');
  const caller = new AbortController();
  const answer = fetch(url + path, { method: 'POST', body: form, signal: caller.signal });
  answer.catch(() => {});
  return { answer, giveUp: () => caller.abort() };
}
const jobs = () => readFileSync(started, 'utf-8').length / 2;
const waiting = async () => (await (await fetch(`${url}/status`)).json() as { queue_depth: number }).queue_depth;
async function until(what: string, check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, `Never happened: ${what}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

const TINY = '/transcribe?model=whisper-tiny';

test('a job stops when its caller goes away, and one that waits never starts', async () => {
  const first = send(TINY, 100);
  await until('the first job starts', () => jobs() === 1);
  const second = send(TINY, 100);
  const third = send(`${TINY}&stream=true`, 100);
  await until('two wait', async () => (await waiting()) === 2);
  second.giveUp();
  await until('one waits', async () => (await waiting()) === 1);
  assert.equal(jobs(), 1);
  first.giveUp();
  await until('the third job starts', () => jobs() === 2);
  assert.equal(await waiting(), 0);
  third.giveUp();
  await until('nothing is being done', async () => (await (await fetch(`${url}/status`)).json() as { status: string }).status === 'idle');
});

test('too much audio at once is refused, until there is room again', async () => {
  const before = jobs();
  const first = send(TINY, 900);
  await until('the first job starts', () => jobs() === before + 1);
  for (const path of [TINY, '/v1/audio/transcriptions']) {
    const answer = await send(path, 900).answer;
    assert.equal(answer.status, 503);
    assert.match(await answer.text(), /"code":"queue_full"/);
  }
  first.giveUp();
  // One by itself is fine, even if it is over the limit.
  let next = send(TINY, 5000);
  await until('there is room again', async () => {
    if (jobs() === before + 2) return true;
    const refused = await Promise.race([next.answer.then(() => true), new Promise<false>(resolve => setTimeout(resolve, 200, false))]);
    if (refused) next = send(TINY, 5000);
    return false;
  });
  next.giveUp();
});
