import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { WhisperProcess } from '../src/backends/whisper-process.js';
import { isAlive } from './fake-python.js';

const childOf = (whisper: WhisperProcess) => (whisper as unknown as { child: ChildProcess | null }).child;
const notAudio = Buffer.from('not audio');

test('a failed job unloads the model when model_ttl is 0', async () => {
  const whisper = new WhisperProcess();
  const job = whisper.transcribe(notAudio, { model: 'whisper-tiny', modelTtl: 0 });
  job.catch(() => {});
  while (!childOf(whisper)) await new Promise(r => setTimeout(r, 5));
  const { pid } = childOf(whisper)!;
  await assert.rejects(job, /could not be read as audio/);
  assert.ok(!isAlive(pid!));
  assert.equal(whisper.loadedModel(), null);
});

test('the process is kept between jobs when model_ttl says so, until unloaded', async () => {
  const whisper = new WhisperProcess();
  await assert.rejects(whisper.transcribe(notAudio, { model: 'whisper-tiny', modelTtl: -1 }));
  const { pid } = childOf(whisper)!;
  await assert.rejects(whisper.transcribe(notAudio, { model: 'whisper-tiny', modelTtl: -1 }));
  assert.equal(childOf(whisper)!.pid, pid);
  await whisper.unload();
  assert.ok(!isAlive(pid!));
});

test('a killed process fails its job, and the next job still runs', async () => {
  const whisper = new WhisperProcess();
  const job = whisper.transcribe(notAudio, { model: 'whisper-tiny', modelTtl: -1 });
  job.catch(() => {});
  while (!childOf(whisper)) await new Promise(r => setTimeout(r, 5));
  childOf(whisper)!.kill('SIGKILL');
  await assert.rejects(job, /stopped unexpectedly \(SIGKILL\).*out of memory/);
  await assert.rejects(whisper.transcribe(notAudio, { model: 'whisper-tiny', modelTtl: 0 }), /could not be read as audio/);
});
