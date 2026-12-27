import type { WordTimestamp } from './backends/types.js';

export interface DiarisedSegment {
  speaker: string;
  start: number;
  end: number;
  text: string;
  words?: WordTimestamp[];
}

interface SpeakerInterval {
  speaker: string;
  start: number;
  end: number;
}

/**
 * Compute the overlap (in seconds) between two [start, end) intervals.
 */
function overlap(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): number {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

/** Seconds from a moment to the nearest part of an interval, or 0 inside it. */
function distance(time: number, { start, end }: SpeakerInterval): number {
  return Math.max(0, start - time, time - end);
}

/** Who said a word: the speaker it overlaps most or, if it falls in a silence, the one nearest its start. */
function speakerOf(word: WordTimestamp, segments: SpeakerInterval[]): string {
  let best = segments[0];
  let bestOverlap = 0;
  let nearest = segments[0];
  for (const segment of segments) {
    const shared = overlap(word.start, word.end, segment.start, segment.end);
    if (shared > bestOverlap) {
      best = segment;
      bestOverlap = shared;
    }
    // A word's start is timed better than its end, which can stretch into the silence after it.
    if (distance(word.start, segment) < distance(word.start, nearest)) nearest = segment;
  }
  return (bestOverlap > 0 ? best : nearest).speaker;
}

/**
 * Label each word with its speaker, and group the words into turns.
 *
 * @param words         Words with their times.
 * @param segments      Speaker segments from pyannote.
 * @param includeWords  Include per-word timing in each returned segment's `words` array.
 * @returns             Speaker-labelled turns with transcript text.
 */
export function alignWordsToDiarisation(
  words: WordTimestamp[],
  segments: SpeakerInterval[],
  includeWords: boolean,
): DiarisedSegment[] {
  if (words.length === 0 || segments.length === 0) {
    return [];
  }

  const wordSpeakers = words.map(word => speakerOf(word, segments));

  // Group consecutive words with the same speaker into turns.
  const turns: DiarisedSegment[] = [];

  let i = 0;
  while (i < words.length) {
    const speaker = wordSpeakers[i];
    const turnWords: WordTimestamp[] = [];
    const turnStart = words[i].start;
    let turnEnd = words[i].end;

    while (i < words.length && wordSpeakers[i] === speaker) {
      turnWords.push(words[i]);
      turnEnd = words[i].end;
      i++;
    }

    const text = turnWords.map(w => w.word).join('').trim();

    const segment: DiarisedSegment = {
      speaker,
      start: turnStart,
      end: turnEnd,
      text,
    };

    if (includeWords) {
      segment.words = turnWords;
    }

    turns.push(segment);
  }

  return turns;
}
