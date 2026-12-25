import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WhisperBackend, collapseTranscriptLoops, mostLikely, tuneEncoder } from '../src/backends/whisper.js';

const SAMPLE_RATE = 16000;

/** PCM where every sample holds its own second, so the fake model can tell where it is. */
function pcmOf(seconds: number): Float32Array {
  const pcm = new Float32Array(seconds * SAMPLE_RATE);
  for (let s = 0; s < seconds; s++) pcm.fill(s, s * SAMPLE_RATE, (s + 1) * SAMPLE_RATE);
  return pcm;
}

/** A backend whose model "hears" one word per second, chosen by absolute time. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function backendHearing(wordAt: (second: number) => string): any {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const backend = new WhisperBackend() as any;
  backend.pipeline = async (pcm: Float32Array) => {
    const chunks = [];
    for (let i = 0; i < pcm.length / SAMPLE_RATE; i++) {
      chunks.push({ text: ` ${wordAt(pcm[i * SAMPLE_RATE])}`, timestamp: [i, i + 0.9] });
    }
    return { text: chunks.map(c => c.text).join(''), chunks };
  };
  return backend;
}

const numbered = (s: number) => `w${s}`;
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => numbered(from + i));

test('words after a repeated word are kept', async () => {
  const backend = backendHearing(s => (s >= 10 && s < 15 ? 'no' : numbered(s)));
  const result = await backend.transcribeSingle(pcmOf(60), 'm', 'en', 60_000, { wordTimestamps: true });
  const expected = [...range(0, 10), 'no', 'no', ...range(15, 60)];
  assert.equal(result.transcript, expected.join(' '));
  assert.equal(result.words.length, expected.length);
  assert.equal(result.words.at(-1).start, 59);
});

test('plain-text loops collapse without touching neighbouring words', () => {
  assert.equal(collapseTranscriptLoops('it was great great great great then we left'), 'it was great great then we left');
  assert.equal(collapseTranscriptLoops('a a apple'), 'a a apple');
});

for (const seconds of [1500, 1800]) {
  test(`long audio (${seconds}s) has no repeated or missing text at segment boundaries`, async () => {
    const result = await backendHearing(numbered).transcribeLong(pcmOf(seconds), 'm', 'en', seconds);
    assert.equal(result.transcript, range(0, seconds).join(' '));
    assert.deepEqual(result.words.map((w: { start: number }) => w.start), Array.from({ length: seconds }, (_, i) => i));
  });
}

test('long audio keeps everything after a repeated word', async () => {
  const backend = backendHearing(s => (s >= 10 && s < 13 ? 'no' : numbered(s)));
  const result = await backend.transcribeLong(pcmOf(1500), 'm', 'en', 1500);
  assert.equal(result.transcript, [...range(0, 10), 'no', 'no', ...range(13, 1500)].join(' '));
});

test('words with no duration stay in the transcript but not in the timed list', async () => {
  for (const seconds of [60, 1500]) {
    const backend = backendHearing(numbered);
    const model = backend.pipeline;
    backend.pipeline = async (pcm: Float32Array) => {
      const result = await model(pcm);
      for (const chunk of result.chunks) {
        if (chunk.text === ' w20') chunk.timestamp = [chunk.timestamp[0], chunk.timestamp[0]];
      }
      return result;
    };
    const result = seconds > 1200
      ? await backend.transcribeLong(pcmOf(seconds), 'm', 'en', seconds)
      : await backend.transcribeSingle(pcmOf(seconds), 'm', 'en', seconds * 1000, { wordTimestamps: true });
    assert.equal(result.transcript, range(0, seconds).join(' '));
    assert.equal(result.words.length, seconds - 1);
  }
});

test('the encoder is asked only for the output that is used, once for the same audio', async () => {
  const asked: unknown[] = [];
  const encoder = { run: async (input: any, outputs?: string[]) => { asked.push(outputs); return input.input_features.data[0]; } };
  tuneEncoder(encoder);
  const audio = (first: number) => ({ input_features: { data: Float32Array.of(first, 2, 3) } });
  assert.equal(await encoder.run(audio(1)), 1);
  assert.equal(await encoder.run(audio(1)), 1);
  assert.equal(await encoder.run(audio(5)), 5);
  assert.deepEqual(asked, [['last_hidden_state'], ['last_hidden_state']]);
});

test('the most likely language is picked, with how sure that is', () => {
  const sure = mostLikely(['en', 'fr', 'de'], [1, 9, 1]);
  assert.equal(sure.code, 'fr');
  assert.ok(sure.probability > 0.99);
  assert.ok(mostLikely(['en', 'fr'], [3, 3]).probability <= 0.5);
});

test('plain transcription asks for time markers, and keeps them out of the live text', async () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const backend = new WhisperBackend() as any;
  let asked: Record<string, any> = {};
  backend.pipeline = async (_pcm: Float32Array, options: Record<string, any>) => {
    asked = options;
    options['callback_function']([{ output_token_ids: [50258, 50364, 7, 8, 50414] }]);
    return { text: ' hello there' };
  };
  backend.pipeline.tokenizer = {
    model: { convert_tokens_to_ids: () => [50257] },
    decode: (tokens: number[]) => tokens.join(' '),
  };
  const partials: unknown[] = [];
  const result = await backend.transcribeSingle(pcmOf(1), 'whisper-base', 'en', 1000, {
    onProgress: (event: { partial?: string }) => partials.push(event.partial),
  });
  assert.equal(asked['return_timestamps'], true);
  assert.deepEqual(partials, ['7 8']);
  assert.equal(result.transcript, 'hello there');
});

test('a download that cannot be saved fails instead of appearing to finish', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'transcribe-readonly-'));
  chmodSync(dir, 0o555);
  try {
    await assert.rejects(new WhisperBackend().pullModel('whisper-tiny', dir), /could not be saved/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
