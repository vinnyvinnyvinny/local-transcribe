import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { createServer as CreateServer } from '../src/server.js';

const LIMIT = 1024 * 1024;
const TOKEN = 'dummy-token-for-tests';
const home = mkdtempSync(join(tmpdir(), 'transcribe-test-'));
let server: ReturnType<typeof CreateServer>;
let url: string;

before(async () => {
  // The config path is resolved from HOME at import time, so set it before importing.
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
  mkdirSync(join(home, '.transcribe'));
  writeFileSync(join(home, '.transcribe', 'config.json'), JSON.stringify({
    hf_token: TOKEN,
    model_ttl: 42,
    cache_dir: join(home, 'models'),
  }));
  const { createServer } = await import('../src/server.js');
  server = createServer({ maxUploadBytes: LIMIT });
  await server.listen({ port: 0, host: '127.0.0.1' });
  url = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
});

after(async () => {
  await server.close();
  rmSync(home, { recursive: true, force: true });
});

async function upload(bytes: number, query = '') {
  const form = new FormData();
  form.append('audio', new Blob([new Uint8Array(bytes)]), 'audio.wav');
  const res = await fetch(`${url}/transcribe${query}`, { method: 'POST', body: form });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

test('/health does not expose the HuggingFace token', async () => {
  const text = await (await fetch(`${url}/health`)).text();
  assert.ok(!text.includes(TOKEN));
  const { config } = JSON.parse(text);
  assert.ok(!('hf_token' in config));
  assert.equal(config.model_ttl, 42); // the rest of the config is still reported
  assert.equal(JSON.parse(text).model_ready, false); // nothing is downloaded here
});

test('with an API key, only the page and /health are open, and neither shows it', async () => {
  const path = join(home, '.transcribe', 'config.json');
  const saved = readFileSync(path);
  process.env['API_KEY'] = 'secret-key';
  try {
    const get = (address: string, authorization?: string) => fetch(url + address, { headers: authorization ? { authorization } : {} });
    for (const address of ['/', '/health']) {
      const res = await get(address);
      assert.equal(res.status, 200);
      assert.ok(!(await res.text()).includes('secret-key'));
    }
    for (const address of ['/models', '/status', '/v1/models', '/nothing-here']) assert.equal((await get(address)).status, 401);
    assert.equal((await get('/models', 'Bearer wrong')).status, 401);
    assert.equal((await get('/models', 'Bearer secret-key')).status, 200);
    assert.equal((await (await get('/v1/models')).json()).error.code, 'invalid_api_key');
    assert.equal((await upload(10)).status, 401);

    // The config file can't set the key or take it away, even when it is broken.
    for (const text of ['{ broken', JSON.stringify({ api_key: null })]) {
      writeFileSync(path, text);
      assert.equal((await get('/models')).status, 401);
    }
  } finally {
    delete process.env['API_KEY'];
    writeFileSync(path, saved);
  }
  assert.equal((await fetch(`${url}/models`)).status, 200);
});

test('/health still answers when the config file names an unknown model', async () => {
  const path = join(home, '.transcribe', 'config.json');
  const saved = readFileSync(path);
  writeFileSync(path, JSON.stringify({ default_model: 'typo' }));
  try {
    const res = await fetch(`${url}/health`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).model_ready, false);
  } finally {
    writeFileSync(path, saved);
  }
});

for (const query of ['', '?stream=true']) {
  test(`an upload over the limit is rejected with 413 ${query}`, async () => {
    const { status, body } = await upload(LIMIT * 5, query);
    assert.equal(status, 413);
    assert.equal(body['code'], 'file_too_large');
  });
}

test('an upload exactly at the limit is not rejected as too large', async () => {
  // Silence is not decodable audio, so it fails later — the point is that it gets past the size check.
  const { status, body } = await upload(LIMIT);
  assert.equal(status, 400);
  assert.equal(body['code'], 'invalid_audio');
});

function statusFor(headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    request(`${url}/models/unload`, { method: 'POST', headers }, res => {
      res.resume();
      resolve(res.statusCode!);
    }).on('error', reject).end();
  });
}

test('other websites and unknown host names are refused; the UI and scripts are not', async () => {
  assert.equal(await statusFor({}), 200);
  assert.equal(await statusFor({ origin: url }), 200);
  assert.equal(await statusFor({ host: 'host.docker.internal:9876' }), 200);
  assert.equal(await statusFor({ origin: 'https://evil.example' }), 403);
  assert.equal(await statusFor({ host: 'evil.example' }), 403);
});

test('a failed download is reported by GET /models', async () => {
  const name = 'whisper-tiny';
  process.env['NODE_OPTIONS'] = '--require=/no/such/file'; // makes the download process fail at once
  const started = await fetch(`${url}/models/${name}/pull`, { method: 'POST' });
  assert.equal(started.status, 202);
  for (;;) {
    const { models } = await (await fetch(`${url}/models`)).json();
    const model = models.find((m: { name: string }) => m.name === name);
    if (!model.downloading) {
      delete process.env['NODE_OPTIONS'];
      assert.match(model.download_error, /stopped unexpectedly/);
      assert.equal(model.downloaded, false);
      return;
    }
    await new Promise(r => setTimeout(r, 50));
  }
});

test('the web page script is valid JavaScript', async () => {
  const html = await (await fetch(url)).text();
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 2); // asking for the key, then the page itself
  for (const [, script] of scripts) assert.doesNotThrow(() => new Function(script)); // parses without running
});

test('bad requests are answered with 400 and a code, not a server error', async () => {
  for (const query of ['language=xx', 'model_ttl=5m', 'model_ttl=-2', 'num_speakers=0', 'num_speakers=two']) {
    const { status, body } = await upload(10, `?${query}`);
    assert.equal(status, 400, query);
    assert.equal(body['code'], 'invalid_parameter', query);
  }
  assert.equal((await upload(10, '?model=huge')).status, 400);
  assert.equal((await upload(10, '?language=ja')).body['code'], 'unsupported_language');
  assert.equal((await upload(10, '?model=parakeet-v3&language=ja')).body['code'], 'unsupported_language');
  assert.equal((await upload(10, '?model=parakeet-v3&language=fr')).body['code'], 'invalid_audio');
  assert.equal((await upload(10, '?language=en&language=fr&model=whisper-tiny')).body['code'], 'invalid_audio');

  for (const init of [{}, { body: '{}', headers: { 'content-type': 'application/json' } }, { body: new FormData() }]) {
    const res = await fetch(`${url}/transcribe`, { method: 'POST', ...init });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, 'no_file');
  }
});

test('other problems have a message and a code too, and an empty request may say it is JSON', async () => {
  const json = { 'content-type': 'application/json' };
  const send = async (method: string, path: string, init: RequestInit = {}) => {
    const res = await fetch(url + path, { method, headers: json, ...init });
    return [res.status, await res.json() as Record<string, any>] as const;
  };
  const [lost, nowhere] = await send('GET', '/nowhere');
  assert.equal(lost, 404);
  assert.deepEqual({ ...nowhere, error: '', message: '' }, { error: '', message: '', code: 'not_found', statusCode: 404 });
  assert.equal((await send('GET', '/v1/nowhere'))[1]['error'].code, 'not_found');
  const [bad, notJson] = await send('POST', '/models/unload', { body: '{bad' });
  assert.equal(bad, 400);
  assert.equal(notJson['code'], 'invalid_request');
  assert.match(notJson['error'], /JSON/);
  assert.equal((await send('POST', '/models/unload'))[0], 200);
  assert.deepEqual(await send('POST', '/models/none/pull'), [404, { error: 'Unknown model: none', code: 'unknown_model' }]);
});
