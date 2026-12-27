import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadModel } from '../src/backends/engines.js';
import { modelByName } from '../src/models.js';
import { WhisperEngine, collapseTranscriptLoops, mostLikely, readWindow, tuneEncoder } from '../src/backends/whisper.js';

const SAMPLE_RATE = 16000;
const END = 50257;
const ZERO = 50364; // the marker for 0.00 s

interface Phrase { text: string; start: number; end: number }

/**
 * An engine with a fake model that "hears" the given phrases. Like Whisper, it leaves a phrase that is
 * cut off by the end of its 30 seconds unfinished. `stopAfter` makes it give up early.
 */
function engineHearing(phrases: Phrase[], seconds: number, stopAfter?: (windowStart: number) => number | undefined) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const engine = new WhisperEngine() as any;
  const asked: Array<Record<string, any>> = [];
  const starts: number[] = [];
  const pcm = new Float32Array(seconds * SAMPLE_RATE).fill(0.5);
  engine.pipeline = async (window: Float32Array, options: Record<string, any>) => {
    const from = window.byteOffset / 4 / SAMPLE_RATE;
    const length = window.length / SAMPLE_RATE;
    asked.push(options);
    starts.push(from);
    const chunks: Array<{ text: string; timestamp: [number, number | null] }> = [];
    const tokens: number[] = [];
    for (const phrase of phrases.filter(p => p.start >= from - 0.02 && p.start < from + length).slice(0, stopAfter?.(from))) {
      const start = Math.max(0, phrase.start - from);
      const isWhole = phrase.end <= from + length;
      tokens.push(ZERO + Math.round(start / 0.02), 7);
      if (isWhole) tokens.push(ZERO + Math.round((phrase.end - from) / 0.02));
      chunks.push({ text: ` ${phrase.text}${isWhole ? '' : '-cut'}`, timestamp: [start, isWhole ? phrase.end - from : null] });
    }
    options['streamer'].put([[50258n, 50259n, 50359n]]);
    for (const token of [...tokens, END]) options['streamer'].put([[BigInt(token)]]);
    options['streamer'].end();
    return { text: '', chunks };
  };
  engine.pipeline.model = { generation_config: { eos_token_id: END, no_timestamps_token_id: ZERO - 1 } };
  engine.pipeline.tokenizer = { decode: (tokens: number[]) => ` ${tokens.length} so far` };
  const run = (options = {}) => engine.transcribePcm(pcm, 'whisper-base', 'en', options);
  return { run, asked, starts };
}

const phrasesOf = (seconds: number, each: number): Phrase[] =>
  Array.from({ length: Math.floor(seconds / each) }, (_, i) => ({ text: `p${i}`, start: i * each, end: (i + 1) * each - 0.2 }));
const textOf = (phrases: Phrase[]) => phrases.map(p => p.text).join(' ');

test('plain-text loops collapse without touching neighbouring words', () => {
  assert.equal(collapseTranscriptLoops('it was great great great great then we left'), 'it was great great then we left');
  assert.equal(collapseTranscriptLoops('a a apple'), 'a a apple');
});

for (const [seconds, each] of [[20, 4], [110, 7], [1500, 7], [400, 11]] as const) {
  test(`${seconds}s of speech has no repeated or missing text where windows meet`, async () => {
    const phrases = phrasesOf(seconds, each);
    const plain = await engineHearing(phrases, seconds).run();
    assert.equal(plain.transcript, textOf(phrases));
    assert.ok(!('words' in plain));

    const { words, transcript } = await engineHearing(phrases, seconds).run({ wordTimestamps: true });
    assert.equal(transcript, textOf(phrases));
    for (const [i, word] of words.entries()) assert.ok(Math.abs(word.start - phrases[i]!.start) < 0.03);
  });
}

test('if Whisper gives up early, it carries on from where it stopped', async () => {
  const phrases = phrasesOf(90, 7);
  const { run, starts } = engineHearing(phrases, 90, from => (from === 0 ? 1 : undefined));
  assert.equal((await run()).transcript, textOf(phrases));
  assert.ok(Math.abs(starts[1]! - phrases[0]!.end) < 0.03);
});

test('a window always moves on, and silence is skipped', () => {
  const marker = (seconds: number) => ZERO + Math.round(seconds / 0.02);
  const loud = () => true;
  const quiet = () => false;
  assert.deepEqual(readWindow([], ZERO, 30, loud), { keepUntil: Infinity, advance: 5 });
  assert.deepEqual(readWindow([], ZERO, 30, quiet), { keepUntil: Infinity, advance: 30 });
  assert.deepEqual(readWindow([marker(0), 7, marker(1)], ZERO, 30, loud), { keepUntil: Infinity, advance: 5 });
  assert.deepEqual(readWindow([marker(0), 7, marker(12)], ZERO, 30, quiet), { keepUntil: Infinity, advance: 30 });
  assert.deepEqual(readWindow([marker(0), 7, marker(12), marker(12), 8], ZERO, 30, quiet), { keepUntil: 12, advance: 12 });
  assert.deepEqual(readWindow([marker(0), 7, 8, 9], ZERO, 30, loud), { keepUntil: Infinity, advance: 30 });
  assert.deepEqual(readWindow([marker(0), 7], ZERO, 3, loud), { keepUntil: Infinity, advance: 3 });
});

test('words after a repeated word are kept', async () => {
  const said = ['no', 'no', 'no', 'no', 'wait', 'for', 'me'].map((text, i) => ({ text, start: i, end: i + 0.8 }));
  const { transcript, words } = await engineHearing(said, 8).run({ wordTimestamps: true });
  assert.equal(transcript, 'no no wait for me');
  assert.equal(words.length, 5);
});

test('words with no duration stay in the transcript but not in the timed list', async () => {
  const said = [{ text: 'one', start: 0, end: 0.8 }, { text: 'two', start: 1, end: 1 }, { text: 'three', start: 2, end: 2.8 }];
  const { transcript, words } = await engineHearing(said, 4).run({ wordTimestamps: true });
  assert.equal(transcript, 'one two three');
  assert.deepEqual(words.map((w: { word: string }) => w.word), [' one', ' three']);
});

test('the language and time markers are asked for, and markers are kept out of the live text', async () => {
  const partials: unknown[] = [];
  const { run, asked } = engineHearing([{ text: 'a', start: 0, end: 1 }, { text: 'b', start: 1, end: 2 }], 3);
  const { language } = await run({ onProgress: (event: { partial?: string }) => { if (event.partial) partials.push(event.partial); } });
  assert.equal(language, 'en');
  assert.equal(asked[0]!['language'], 'en');
  assert.equal(asked[0]!['return_timestamps'], true);
  assert.equal(partials.at(-1), ' 2 so far');
});

test('the encoder is asked only for the output that is used, once for the same audio', async () => {
  const asked: unknown[] = [];
  const encoder = {
    run: async (input: any, outputs?: string[]) => { asked.push(outputs); return { last_hidden_state: input.input_features.data[0] }; },
  };
  tuneEncoder(encoder);
  const audio = (first: number) => ({ input_features: { data: Float32Array.of(first, 2, 3) } });
  const first = await encoder.run(audio(1));
  first.last_hidden_state = 'wrapped by the library';
  assert.equal((await encoder.run(audio(1))).last_hidden_state, 1);
  assert.equal((await encoder.run(audio(5))).last_hidden_state, 5);
  assert.deepEqual(asked, [['last_hidden_state'], ['last_hidden_state']]);
});

test('the most likely language is picked, with how sure that is', () => {
  const sure = mostLikely(['en', 'fr', 'de'], [1, 9, 1]);
  assert.equal(sure.code, 'fr');
  assert.ok(sure.probability > 0.99);
  assert.ok(mostLikely(['en', 'fr'], [3, 3]).probability <= 0.5);
});

test('a download that cannot be saved fails instead of appearing to finish', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'transcribe-readonly-'));
  chmodSync(dir, 0o555);
  try {
    for (const name of ['whisper-tiny', 'parakeet-v3']) {
      await assert.rejects(downloadModel(modelByName(name)!, dir), /could not be saved/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('phrases keep Whisper\'s own times, and settled text is never taken back', async () => {
  const spoken = phrasesOf(70, 7);
  const settled: string[] = [];
  const { transcript, phrases } = await engineHearing(spoken, 70).run({
    phrases: true,
    onProgress: (event: { status: string; text?: string }) => { if (event.status === 'settled') settled.push(event.text!); },
  });
  assert.deepEqual(phrases.map((p: Phrase) => p.text), spoken.map(p => p.text));
  assert.ok(phrases.every((p: Phrase, i: number) => Math.abs(p.start - spoken[i]!.start) < 0.05));
  assert.ok(settled.length > 1);
  settled.forEach((text, i) => assert.ok((settled[i + 1] ?? ` ${transcript}`).startsWith(text)));
});
