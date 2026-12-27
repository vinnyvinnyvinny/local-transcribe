import type { Phrase, WordTimestamp } from './backends/types.js';

// Common limits for subtitles: two lines of 42 characters, for up to 7 seconds.
const MAX_CHARACTERS = 84;
const MAX_SECONDS = 7;
const PAUSE_S = 1;

const endsSentence = (text: string) => /[.!?。！？…]["'”’)\]]*$/.test(text);

/** Joins timed words into phrases short enough for subtitles, ending at sentences and pauses where possible. */
export function toPhrases(words: WordTimestamp[]): Phrase[] {
  const phrases: Phrase[] = [];
  for (const { word, start, end } of words) {
    const last = phrases.at(-1);
    if (last && !endsSentence(last.text) && start - last.end < PAUSE_S
      && end - last.start <= MAX_SECONDS && last.text.length + word.length <= MAX_CHARACTERS) {
      last.text += word;
      last.end = end;
    } else {
      phrases.push({ text: word.trimStart(), start, end });
    }
  }
  return phrases.filter(p => p.text);
}
