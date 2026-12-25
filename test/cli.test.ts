import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { freePort } from './fake-python.js';

const home = mkdtempSync(join(tmpdir(), 'transcribe-cli-'));
const configPath = join(home, '.transcribe', 'config.json');
mkdirSync(join(home, '.transcribe'));
after(() => rmSync(home, { recursive: true, force: true }));

const TOKEN = 'dummy-token-for-tests';
const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
for (const name of ['HF_TOKEN', 'PORT', 'DOCKER_ENV']) delete env[name];

function transcribe(args: string[], extraEnv: NodeJS.ProcessEnv = {}, input = '') {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { env: { ...env, ...extraEnv } });
  let output = '';
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  child.stdin.end(input);
  const done = new Promise<{ code: number | null; output: string }>(r => child.on('close', code => r({ code, output })));
  return { child, done };
}

test('other commands find a service started on another port', async () => {
  const port = await freePort();
  const service = transcribe(['start', '--port', String(port)]);
  try {
    while (!(await fetch(`http://127.0.0.1:${port}/health`).then(r => r.ok, () => false))) {
      assert.equal(service.child.exitCode, null, 'the service stopped early');
      await new Promise(r => setTimeout(r, 100));
    }
    const { code, output } = await transcribe(['unload']).done;
    assert.match(output, /No model is currently loaded/);
    assert.equal(code, 0);
    assert.match((await transcribe(['stop']).done).output, /Stopped service/);
    await service.done;
    assert.ok(!existsSync(join(home, '.transcribe', 'server.pid')));
  } finally {
    service.child.kill('SIGKILL');
  }
});

test('an invalid port is refused', async () => {
  const { code, output } = await transcribe(['start', '--port', 'abc']).done;
  assert.equal(code, 1);
  assert.match(output, /Invalid port: abc/);
});

test('setup never puts the token on a command line, and saves it readable only by the user', async () => {
  const bin = join(home, 'bin');
  mkdirSync(bin);
  // Records how it was called, then fails when started as the sidecar, which ends the setup.
  writeFileSync(join(bin, 'python3'), `#!/bin/sh\necho "$@" >> "${home}/calls"\n[ "$HF_TOKEN" = "${TOKEN}" ] && echo "token in environment" >> "${home}/calls"\ncase "$1" in *.py) exit 1;; esac\n`);
  chmodSync(join(bin, 'python3'), 0o755);
  writeFileSync(configPath, '{"model_ttl": 7}', { mode: 0o644 });

  const { output } = await transcribe(['diarize-setup'], { PATH: bin + delimiter + env['PATH'] }, `${TOKEN}\n`).done;
  const calls = readFileSync(join(home, 'calls'), 'utf-8');
  assert.match(calls, /from_pretrained/);
  assert.match(calls, /token in environment/);
  assert.ok(!calls.includes(TOKEN));
  assert.ok(!output.includes(TOKEN));
  assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf-8')), { model_ttl: 7, hf_token: TOKEN });
  assert.equal(statSync(configPath).mode & 0o777, 0o600);

  assert.ok(!(await transcribe(['config']).done).output.includes(TOKEN));
});
