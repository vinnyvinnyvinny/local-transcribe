import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hearAgain, hearInWindows, removeAbandonedDownloads, toWords } from '../src/backends/parakeet.js';

const word = (start: number, length = 0.8) => ({ word: ` w${start}`, start, end: start + length });
const speech = (seconds: number) => Array.from({ length: seconds }, (_, i) => word(i));
const names = (words: Array<{ word: string }>) => words.map(w => w.word);

/** Hears whichever words lie fully inside the window. Those cut off by its edges come out wrong. */
const hearing = (said: ReturnType<typeof speech>) => async (from: number, to: number) => said
  .filter(w => w.end > from && w.start < to)
  .map(w => (w.start >= from && w.end <= to ? w : { word: ' (cut off)', start: Math.max(w.start, from), end: Math.min(w.end, to) }));

test('windows join without losing, repeating or cutting words', async () => {
  for (const seconds of [1, 59, 60, 61, 110, 111, 600]) {
    const said = speech(seconds);
    assert.deepEqual(names(await hearInWindows(hearing(said), 0, seconds)), names(said));
  }
});

test('a word timed slightly differently in two windows is kept once', async () => {
  const said = speech(110);
  const hear = async (from: number, to: number) =>
    (await hearing(said)(from, to)).map(w => ({ ...w, start: w.start + from * 0.003, end: w.end + from * 0.003 }));
  assert.deepEqual(names(await hearInWindows(hear, 0, 110)), names(said));
});

test('speech missed in the middle is heard again', async () => {
  const said = speech(100);
  const asked: number[][] = [];
  const hear = async (from: number, to: number) => { asked.push([from, to]); return hearing(said)(from, to); };
  const missing = said.filter(w => w.start < 30 || w.start >= 57);
  assert.deepEqual(names(await hearAgain(missing, 100, hear, () => true)), names(said));
  assert.equal(asked.length, 1);

  // Also at the very start and end.
  assert.deepEqual(names(await hearAgain(said.slice(8, 90), 100, hear, () => true)), names(said));
});

test('silence and short pauses are not heard again', async () => {
  const fail = async () => { throw new Error('should not listen'); };
  await hearAgain([word(0), word(30)], 31, fail, () => false);
  await hearAgain([word(0), word(3)], 5, fail, () => true);
});

test('a long stretch without words is heard in windows, not all at once', async () => {
  const lengths: number[] = [];
  await hearAgain([], 3600, async (from, to) => { lengths.push(to - from); return []; }, () => true);
  assert.ok(Math.max(...lengths) <= 60);
});

test('pieces are put back together into words', () => {
  const pieces = ['▁Hel', 'lo', ',', '▁wor', 'ld', '.'].map((piece, i) => ({ piece, start: i, end: i + 1 }));
  assert.deepEqual(toWords(pieces), [{ word: ' Hello,', start: 0, end: 3 }, { word: ' world.', start: 3, end: 6 }]);
});

test('abandoned downloads are removed, but not one in progress', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'transcribe-parts-'));
  try {
    for (const name of ['old.part', 'new.part', 'model.onnx']) writeFileSync(join(dir, name), '');
    utimesSync(join(dir, 'old.part'), 0, 0);
    utimesSync(join(dir, 'model.onnx'), 0, 0);
    await removeAbandonedDownloads(dir);
    assert.deepEqual(readdirSync(dir).sort(), ['model.onnx', 'new.part']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
