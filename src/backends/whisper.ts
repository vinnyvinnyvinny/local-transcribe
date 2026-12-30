import type { ProgressEvent, SpeechEngine, TranscribeOptions, TranscriptResult, WordTimestamp } from './types.js';
import { decodeAudio, loudness, SAMPLE_RATE } from '../audio.js';
import { LANGUAGES } from '../languages.js';
import { isModelDownloaded, modelByName, type KnownModel } from '../models.js';
import { toPhrases } from '../phrases.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Pipeline = any;

const WINDOW_S = 30; // Whisper hears 30 seconds at a time
const WINDOW_SAMPLES = WINDOW_S * SAMPLE_RATE;
const MAX_TOKENS = 440; // per window. Just under what the model can hold

// Error prefixes — caught by server to set appropriate HTTP status codes.
export const ERR_TINY_MODEL = 'WORD_TIMESTAMPS_TINY:';
export const ERR_BUG551 = 'WORD_TIMESTAMPS_BUG551:';

// Post-processing: collapse hallucination loops.
// Whisper can get stuck repeating a word when the model loses confidence. Collapse any
// run of 3+ identical words to MAX_REPEATS, and always keep what follows the run: people
// do say "no, no, no", so a run is not evidence that the rest of the audio is bad.
const MAX_REPEATS = 2;

function cleanToken(w: string): string {
  return w.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function collapseWordLoops(words: WordTimestamp[]): WordTimestamp[] {
  const kept: WordTimestamp[] = [];
  let previous = '';
  let run = 0;
  for (const word of words) {
    const token = cleanToken(word.word);
    run = token && token === previous ? run + 1 : 1;
    previous = token;
    if (run <= MAX_REPEATS) kept.push(word);
  }
  return kept;
}

/**
 * Whisper sometimes gives a word no duration (start === end). Some are hallucinations but many
 * are real words, so they stay in the transcript and are left out only of the timed word list.
 */
function finaliseWords(heard: WordTimestamp[]): { transcript: string; words: WordTimestamp[] } {
  return {
    transcript: collapseWordLoops(heard).map(w => w.word).join('').trim(),
    words: collapseWordLoops(heard.filter(w => w.end > w.start)),
  };
}

/** Picks the highest score, and says how likely it is compared with the others. */
export function mostLikely(codes: string[], scores: number[]): { code: string; probability: number } {
  const top = Math.max(...scores);
  const total = scores.reduce((sum, score) => sum + Math.exp(score - top), 0);
  return { code: codes[scores.indexOf(top)]!, probability: 1 / total };
}

export function collapseTranscriptLoops(text: string): string {
  // Match any word repeated 3+ times consecutively (case-insensitive) and keep only 2.
  return text.replace(/\b(\w+)((?:\s+\1\b){2,})/gi, '$1 $1');
}

const MIN_REST_S = 2;     // a shorter rest of the window is not worth hearing again
const REST_LOUDNESS = 0.3; // compared with the whole recording
const MIN_ADVANCE_S = 5;  // so that music, say, can't make it crawl

/**
 * Decides how much of a window to keep, and where the next one starts, from the time markers that
 * Whisper puts around each phrase.
 *
 * A phrase cut off by the end of the window is heard again from its beginning. Whisper also gives
 * up early sometimes, so if it stopped while there is still sound, the next window starts there.
 *
 * @param tokens everything Whisper said, with time markers counted from `markerZero` in steps of 0.02 s
 */
export function readWindow(
  tokens: number[],
  markerZero: number,
  length: number,
  hasSound: (from: number, to: number) => boolean,
): { keepUntil: number; advance: number } {
  const times = tokens.map(t => (t >= markerZero ? (t - markerZero) * 0.02 : null));
  const endsWithMarker = times.length >= 2 && times.at(-1) !== null && times.at(-2) === null;

  if (!endsWithMarker) {
    // Two markers in a row: the end of one phrase, then the start of the next.
    const phraseEnd = times.findLast((time, i) => time !== null && i + 1 < times.length && times[i + 1] !== null);
    if (phraseEnd) return { keepUntil: phraseEnd, advance: phraseEnd };
  }
  const heardUntil = endsWithMarker ? Math.min(times.at(-1)!, length) : times.some(t => t === null) ? length : 0;
  if (length - heardUntil > MIN_REST_S && hasSound(heardUntil, length)) {
    return { keepUntil: Infinity, advance: Math.min(length, Math.max(heardUntil, MIN_ADVANCE_S)) };
  }
  return { keepUntil: Infinity, advance: length };
}

/** Loads and runs Whisper in the current process. The server uses it through SpeechProcess. */
export class WhisperEngine implements SpeechEngine {
  private pipeline: Pipeline = null;
  private loaded: KnownModel | null = null;

  async transcribe(audioPath: string, options: TranscribeOptions): Promise<TranscriptResult> {
    const modelName = options.model ?? 'whisper-base';
    const model = modelByName(modelName);
    if (!model) throw new Error(`Unknown model: ${modelName}`);
    const requested = options.language ?? 'auto';
    const onProgress = options.onProgress;

    // Word timestamps: tiny model guard — fail fast before any expensive work.
    if (options.wordTimestamps && model.name === 'whisper-tiny') {
      throw new Error(`${ERR_TINY_MODEL} whisper-tiny does not produce reliable word-level timestamps. Use whisper-base or larger.`);
    }

    const pcmData = await decodeAudio(audioPath);

    // Reuse the loaded pipeline if it's the same model; otherwise reload.
    if (this.loaded !== model) {
      await this.dispose();
      this.pipeline = await loadPipeline(model, options.cacheDir, onProgress);
      this.loaded = model;
    } else {
      console.log(`[whisper] Reusing loaded model: ${model.name}`);
    }

    onProgress?.({ status: 'transcribing' });

    // Always tell the model which language to expect. Otherwise the library assumes English.
    const language = requested === 'auto' ? await this.detectLanguage(pcmData) : requested;

    return this.transcribePcm(pcmData, model.name, language, options);
  }

  private async transcribePcm(
    pcm: Float32Array,
    modelName: string,
    language: string,
    { wordTimestamps, phrases, onProgress }: TranscribeOptions,
  ): Promise<TranscriptResult> {
    const duration = pcm.length / SAMPLE_RATE;
    const { tokenizer, model } = this.pipeline;
    // Special tokens and time markers all come after the ordinary tokens, starting with this one.
    const [firstSpecial] = [model.generation_config.eos_token_id].flat();
    const markerZero = model.generation_config.no_timestamps_token_id + 1;
    const usual = loudness(pcm);

    // Phrases, or single words with wordTimestamps.
    const heard: WordTimestamp[] = [];
    for (let start = 0; duration - start > 0.1;) {
      const window = pcm.subarray(Math.round(start * SAMPLE_RATE), Math.round((start + WINDOW_S) * SAMPLE_RATE));
      const length = window.length / SAMPLE_RATE;
      const before = heard.map(w => w.word).join('');

      const tokens: number[] = [];
      let isPrompt = true;
      const streamer = {
        put([added]: bigint[][]) {
          if (isPrompt) { isPrompt = false; return; }
          tokens.push(...added!.map(Number));
          const spoken = tokens.filter(t => t < firstSpecial);
          if (spoken.length) onProgress?.({ status: 'transcribing', partial: before + tokenizer.decode(spoken) });
        },
        end() {},
      };

      const { chunks } = await this.pipeline(window, {
        task: 'transcribe',
        language,
        // Without time markers, Whisper often gives up after a word or two on audio that starts mid-sentence.
        return_timestamps: wordTimestamps ? 'word' : true,
        // Also stops the library from listening again by itself, which takes much longer than this does.
        max_new_tokens: MAX_TOKENS,
        // Hallucination loop mitigation: bans any 15-gram that has already appeared in
        // the current window's output. N=5 blocked "I" after "Yeah It Was Great" (the first
        // 5-gram [Yeah,It,Was,Great,I] prevented the identical continuation of the second
        // instance), causing the tail to be replaced with hallucinated "Great"s. N=15 requires
        // a 14-token matching prefix before any ban fires — fine for real repetition loops
        // (14+ identical consecutive tokens) but safe for short repeated phrases.
        no_repeat_ngram_size: 15,
        streamer,
      }) as { chunks?: Array<{ text: string; timestamp: [number, number | null] }> };

      const said = tokens.filter(t => t !== firstSpecial); // that is also how it says it has finished
      const { keepUntil, advance } = readWindow(said, markerZero, length, (from, to) =>
        loudness(window.subarray(Math.floor(from * SAMPLE_RATE), Math.ceil(to * SAMPLE_RATE))) > usual * REST_LOUDNESS);
      for (const { text, timestamp: [from, to] } of chunks ?? []) {
        if (from < keepUntil - 0.01) heard.push({ word: text, start: start + from, end: start + Math.min(to ?? length, length) });
      }
      start += advance;
      const settled = heard.map(w => w.word).join('');
      if (settled) onProgress?.({ status: 'settled', text: settled });
    }

    const result = { duration_ms: Math.round(duration * 1000), model_used: modelName, language };
    if (!wordTimestamps) {
      return {
        transcript: collapseTranscriptLoops(heard.map(w => w.word).join('').trim()),
        ...result,
        ...(phrases && {
          phrases: heard.map(({ word, start, end }) => ({ text: collapseTranscriptLoops(word.trim()), start, end })).filter(p => p.text),
        }),
      };
    }

    // Bug #551 guard: all timestamps equal is the known broken-output signature.
    if (heard.length > 1 && heard.every(w => w.start === heard[0]!.start)) {
      throw new Error(`${ERR_BUG551} All word timestamps are equal — broken output. Try again or use chunk-level timestamps.`);
    }
    return { ...finaliseWords(heard), ...result, ...(phrases && { phrases: toPhrases(collapseWordLoops(heard)) }) };
  }

  /** The language spoken at the start, moving on if the first 30 seconds are unclear (silence, music). */
  private async detectLanguage(pcm: Float32Array): Promise<string> {
    const { model, processor } = this.pipeline;
    const { Tensor } = await import('@huggingface/transformers');
    const { lang_to_id: ids, decoder_start_token_id: start } = model.generation_config;
    const codes = LANGUAGES.map(([code]) => code).filter(code => `<|${code}|>` in ids);

    let best = { code: 'en', probability: 0 };
    for (let at = 0; at < Math.min(pcm.length, 3 * WINDOW_SAMPLES) && best.probability < 0.5; at += WINDOW_SAMPLES) {
      const { input_features } = await processor(pcm.subarray(at, at + WINDOW_SAMPLES));
      const { logits } = await model({
        input_features,
        decoder_input_ids: new Tensor('int64', BigInt64Array.from([BigInt(start)]), [1, 1]),
      });
      const heard = mostLikely(codes, codes.map(code => logits.data[ids[`<|${code}|>`]]));
      if (heard.probability > best.probability) best = heard;
    }
    console.log(`[whisper] Language: ${best.code} (${Math.round(best.probability * 100)}%)`);
    return best.code;
  }

  async download(model: KnownModel, cacheDir?: string): Promise<void> {
    await (await loadPipeline(model, cacheDir)).dispose();
  }

  async dispose(): Promise<void> {
    await this.pipeline?.dispose();
    this.pipeline = null;
    this.loaded = null;
  }
}

/**
 * The files for whisper-large also make the encoder return its attention tables: 5.8 GB of them for
 * every 30 seconds of audio. Nothing uses them, so ask only for the result.
 *
 * Also keeps the last result, because language detection and transcription both start by encoding
 * the same 30 seconds, and that is slow.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function tuneEncoder(encoder: any): void {
  const run = encoder.run.bind(encoder);
  let last: { audio: Float32Array; output: unknown } | null = null;
  encoder.run = async (input: { input_features: { data: Float32Array } }) => {
    const audio = input.input_features.data;
    if (last?.audio.length === audio.length && last.audio.every((x, i) => x === audio[i])) return { ...last.output as object };
    last = null;
    const output = await run(input, ['last_hidden_state']);
    // Copies, because the library wraps the results it is given in its own type.
    last = { audio: audio.slice(), output: { ...output } };
    return output;
  };
}

async function loadPipeline(
  model: KnownModel,
  cacheDir?: string,
  onProgress?: (event: ProgressEvent) => void,
): Promise<Pipeline> {
  const { pipeline, env } = await import('@huggingface/transformers');
  if (cacheDir) env.cacheDir = cacheDir;
  // The library's own "revision" option would look for the files in another folder, and download them again.
  env.remotePathTemplate = `{model}/resolve/${model.revision}/`;
  const isDownloaded = !!cacheDir && isModelDownloaded(model, cacheDir);

  let reported = -1;

  console.log(`[whisper] Loading model: ${model.repo}`);
  onProgress?.({ status: 'loading', model: model.repo });
  const pipe: Pipeline = await pipeline('automatic-speech-recognition', model.repo, {
    device: 'cpu',
    dtype: 'q8',
    session_options: { logSeverityLevel: 3 }, // errors only
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    progress_callback: (progress: any) => {
      // Also reported while reading a model that is already on disk, which takes no time worth showing.
      if (progress.status !== 'progress_total' || isDownloaded) return;
      const percent = Math.floor(progress.progress);
      if (percent === reported) return;
      reported = percent;
      onProgress?.({ status: 'downloading', model: model.repo, progress: percent });
    },
  });
  tuneEncoder(pipe.model.sessions.model);
  console.log('[whisper] Model loaded.');
  return pipe;
}
