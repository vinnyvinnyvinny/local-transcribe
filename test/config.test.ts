import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'transcribe-config-'));
mkdirSync(join(home, '.transcribe'));
process.env['HOME'] = home;
process.env['USERPROFILE'] = home;
process.env['LANGUAGE'] = 'en_GB:en'; // a common Linux locale setting, not a Whisper language
const { loadConfig } = await import('../src/config.js');

const NAMES = ['PORT', 'WHISPER_MODEL', 'WHISPER_LANGUAGE', 'MODEL_TTL', 'HF_TOKEN', 'ALLOWED_HOSTS', 'WHISPER_CACHE_DIR', 'AUTO_DOWNLOAD'];
beforeEach(() => {
  for (const name of NAMES) delete process.env[name];
  writeFileSync(join(home, '.transcribe', 'config.json'), JSON.stringify({ port: 1111, model_ttl: 5, hf_token: 'saved', language: 'fr' }));
});
after(() => rmSync(home, { recursive: true, force: true }));

test('environment variables take precedence over the config file, then defaults apply', async () => {
  Object.assign(process.env, { PORT: '2222', MODEL_TTL: '0', HF_TOKEN: 'from-env', AUTO_DOWNLOAD: 'true' });
  const config = await loadConfig();
  assert.equal(config.port, 2222);
  assert.equal(config.model_ttl, 0);
  assert.equal(config.auto_download, true);
  assert.equal(config.hf_token, 'from-env');
  assert.equal(config.language, 'fr');
  assert.equal(config.default_model, 'parakeet-v3');
});

test('empty variables, as Docker Compose passes for unset ones, change nothing', async () => {
  for (const name of NAMES) process.env[name] = '';
  const config = await loadConfig();
  assert.deepEqual([config.port, config.model_ttl, config.hf_token, config.language], [1111, 5, 'saved', 'fr']);
});

test('a system LANGUAGE setting is not mistaken for a transcription language', async () => {
  writeFileSync(join(home, '.transcribe', 'config.json'), '{}');
  assert.equal((await loadConfig()).language, 'auto');
});

test('invalid variables are reported by name', async () => {
  for (const [name, value] of [['PORT', '99999'], ['MODEL_TTL', '5m'], ['AUTO_DOWNLOAD', 'yes'], ['WHISPER_MODEL', 'huge'], ['WHISPER_LANGUAGE', 'xx']] as const) {
    process.env[name] = value;
    await assert.rejects(loadConfig(), new RegExp(`${name} is "${value}"`));
    delete process.env[name];
  }
});

test('the full name of a model works too', async () => {
  process.env['WHISPER_MODEL'] = 'whisper-large-v3';
  assert.equal((await loadConfig()).default_model, 'whisper-large');
});
