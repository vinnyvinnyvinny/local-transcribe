import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alignWordsToDiarisation } from '../src/diarize.js';

const turns = (...args: Parameters<typeof alignWordsToDiarisation>) =>
  alignWordsToDiarisation(...args).map(({ speaker, text }) => `${speaker}: ${text}`);

test('a word in the silence between speakers goes to the one nearest its start', () => {
  // Real times: "it." falls between the speakers, and is closer to the middle of B's short segment.
  const words = [
    { word: ' send', start: 9.04, end: 9.52 },
    { word: ' it.', start: 9.52, end: 10.48 },
    { word: ' That', start: 10.48, end: 10.8 },
  ];
  const speakers = [
    { speaker: 'A', start: 6.376, end: 9.346 },
    { speaker: 'B', start: 10.696, end: 11.675 },
  ];
  assert.deepEqual(turns(words, speakers, false), ['A: send it.', 'B: That']);
});

test('a stretched word stays with the speaker nearest its start, even if its end is nearer the next', () => {
  const words = [{ word: ' with.', start: 1.2, end: 1.95 }];
  const speakers = [{ speaker: 'A', start: 0, end: 1 }, { speaker: 'B', start: 2, end: 3 }];
  assert.deepEqual(turns(words, speakers, false), ['A: with.']);
});

test('a word that overlaps two speakers goes to the one it overlaps most', () => {
  const words = [{ word: ' Sure.', start: 0.9, end: 1.5 }];
  const speakers = [{ speaker: 'A', start: 0, end: 1 }, { speaker: 'B', start: 1.1, end: 3 }];
  assert.deepEqual(turns(words, speakers, false), ['B: Sure.']);
});

test('words before the first speaker and after the last are kept', () => {
  const words = [{ word: ' Hello', start: 0, end: 0.4 }, { word: ' bye', start: 9, end: 9.4 }];
  const speakers = [{ speaker: 'A', start: 1, end: 2 }, { speaker: 'B', start: 5, end: 8 }];
  assert.deepEqual(turns(words, speakers, false), ['A: Hello', 'B: bye']);
});
