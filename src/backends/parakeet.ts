import { createWriteStream } from 'fs';
import { mkdir, readdir, readFile, rename, rm, stat } from 'fs/promises';
import { join } from 'path';
import { Readable } from 'stream';
import { pipeline as pipe } from 'stream/promises';
import * as ort from 'onnxruntime-node';
import { decodeAudio, loudness, SAMPLE_RATE } from '../audio.js';
import { modelByName, type KnownModel } from '../models.js';
import { toPhrases } from '../phrases.js';
import type { ProgressEvent, SpeechEngine, TranscribeOptions, TranscriptResult, WordTimestamp } from './types.js';

// The exact files this code was tested with: the author replaces them from time to time.
const REVISION = '14bad591109f9512ad41f964d38c55b3c5d4a67e';
const FILES = ['encoder-model.int8.onnx', 'decoder_joint-model.int8.onnx', 'vocab.txt'] as const;

const FRAME_S = 0.08;        // the model decides what was said in steps of this length
const STATE_SIZE = 640;
const MAX_TOKENS_PER_FRAME = 10; // stops it repeating itself forever on the same step

// Long recordings are heard in overlapping windows, as memory grows with the length of each.
const WINDOW_S = 60;
const OVERLAP_S = 10;

// A pause at least this long, with sound in it, is suspicious: see hearAgain().
const GAP_S = 3;
const GAP_CONTEXT_S = 2;
const GAP_LOUDNESS = 0.3; // compared with the whole recording

type Hear = (from: number, to: number) => Promise<WordTimestamp[]>;
const middle = (word: WordTimestamp) => (word.start + word.end) / 2;

/** Hears a stretch of any length, joining the windows by when each word was said. */
export async function hearInWindows(hear: Hear, from: number, to: number, onWords?: (words: WordTimestamp[]) => void): Promise<WordTimestamp[]> {
  const words: WordTimestamp[] = [];
  for (let start = from; ; start += WINDOW_S - OVERLAP_S) {
    const end = Math.min(start + WINDOW_S, to);
    const isLast = end >= to;
    // Words near the edge of a window lack context. Take them from the next one, which starts earlier.
    const until = isLast ? Infinity : end - OVERLAP_S / 2;
    const heardUpTo = words.at(-1)?.end ?? -Infinity;
    words.push(...(await hear(start, end)).filter(word => middle(word) > heardUpTo && middle(word) < until));
    onWords?.(words);
    if (isLast) return words;
  }
}

/**
 * Parakeet sometimes falls silent for many seconds while people are talking, and carries on later.
 * Every word has a time, so that shows as a gap. Hearing just that stretch again, from a fresh
 * start, usually recovers it.
 */
export async function hearAgain(
  words: WordTimestamp[],
  duration: number,
  hear: Hear,
  hasSound: (from: number, to: number) => boolean,
): Promise<WordTimestamp[]> {
  const complete: WordTimestamp[] = [];
  let from = 0;
  for (const next of [...words, null]) {
    const to = next?.start ?? duration;
    if (to - from >= GAP_S && hasSound(from, to)) {
      const found = await hearInWindows(hear, Math.max(0, from - GAP_CONTEXT_S), Math.min(duration, to + GAP_CONTEXT_S));
      const missed = found.filter(word => middle(word) > from && middle(word) < to);
      if (missed.length) console.log(`[parakeet] Recovered ${missed.length} words between ${from.toFixed(0)}s and ${to.toFixed(0)}s`);
      complete.push(...missed);
    }
    if (next) {
      complete.push(next);
      from = next.end;
    }
  }
  return complete;
}

/** Puts pieces of words back together. "▁" marks the start of a word. */
export function toWords(tokens: Array<{ piece: string; start: number; end: number }>): WordTimestamp[] {
  const words: WordTimestamp[] = [];
  for (const { piece, start, end } of tokens) {
    const last = words.at(-1);
    if (last && !piece.startsWith('▁')) {
      last.word += piece;
      last.end = end;
    } else {
      words.push({ word: ' ' + piece.replace(/^▁/, ''), start, end });
    }
  }
  return words;
}

/** An interrupted download leaves its unfinished file behind. One still in progress keeps changing. */
export async function removeAbandonedDownloads(dir: string): Promise<void> {
  for (const name of await readdir(dir)) {
    if (!name.endsWith('.part')) continue;
    const path = join(dir, name);
    const file = await stat(path).catch(() => null);
    if (file && Date.now() - file.mtimeMs > 10 * 60_000) await rm(path, { force: true });
  }
}

function indexOfMax(values: Float32Array, from: number, to: number): number {
  let best = from;
  for (let i = from + 1; i < to; i++) if (values[i]! > values[best]!) best = i;
  return best - from;
}

interface Loaded {
  model: KnownModel;
  encoder: ort.InferenceSession;
  decoder: ort.InferenceSession;
  vocabulary: string[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  toFeatures: any;
}

/** NVIDIA Parakeet: several times faster than Whisper, for European languages. */
export class ParakeetEngine implements SpeechEngine {
  private loaded: Loaded | null = null;

  async transcribe(audioPath: string, options: TranscribeOptions): Promise<TranscriptResult> {
    const model = modelByName(options.model ?? 'parakeet-v3');
    if (!model) throw new Error(`Unknown model: ${options.model}`);
    const { onProgress } = options;

    const pcm = await decodeAudio(audioPath);
    const duration = pcm.length / SAMPLE_RATE;
    if (this.loaded?.model !== model) await this.load(model, options.cacheDir, onProgress);
    onProgress?.({ status: 'transcribing' });

    const hear: Hear = async (from, to) =>
      (await this.hear(pcm.subarray(Math.round(from * SAMPLE_RATE), Math.round(to * SAMPLE_RATE))))
        .map(word => ({ word: word.word, start: word.start + from, end: word.end + from }));
    const textOf = (words: WordTimestamp[]) => words.map(w => w.word).join('').trim();

    const heard = await hearInWindows(hear, 0, duration, words => {
      if (!words.length) return;
      onProgress?.({ status: 'transcribing', partial: textOf(words) });
      onProgress?.({ status: 'settled', text: textOf(words) });
    });
    const usual = loudness(pcm);
    const complete = await hearAgain(heard, duration, hear, (from, to) =>
      loudness(pcm.subarray(Math.floor(from * SAMPLE_RATE), Math.ceil(to * SAMPLE_RATE))) > usual * GAP_LOUDNESS);

    const round = (seconds: number) => Math.round(seconds * 100) / 100;
    const words = complete.map(w => ({ ...w, start: round(w.start), end: round(w.end) }));
    return {
      transcript: textOf(words),
      duration_ms: Math.round(duration * 1000),
      model_used: model.name,
      language: options.language ?? 'auto', // it recognises the language, but doesn't say which it was
      ...(options.wordTimestamps && { words }),
      ...(options.phrases && { phrases: toPhrases(words) }),
    };
  }

  /** Transcribes one stretch of audio, short enough to fit in memory. */
  private async hear(pcm: Float32Array): Promise<WordTimestamp[]> {
    const { encoder, decoder, vocabulary, toFeatures } = this.loaded!;
    const frames = Math.floor(pcm.length / 160);
    if (frames < 10) return []; // under a tenth of a second

    const { input_features: features } = await toFeatures(pcm);
    const bands = features.dims[2];
    const signal = new Float32Array(bands * frames);
    for (let t = 0; t < frames; t++) {
      for (let b = 0; b < bands; b++) signal[b * frames + t] = features.data[t * bands + b];
    }
    const encoded = await encoder.run({
      audio_signal: new ort.Tensor('float32', signal, [1, bands, frames]),
      length: new ort.Tensor('int64', [BigInt(frames)], [1]),
    });
    const steps = Number(encoded['encoded_lengths']!.data[0]);
    const [, size, stride] = encoded['outputs']!.dims as [number, number, number];
    const sound = encoded['outputs']!.data as Float32Array;

    // At each step the decoder says which token comes next, if any, and how many steps to move on.
    const blank = vocabulary.length - 1;
    const silence = () => new ort.Tensor('float32', new Float32Array(2 * STATE_SIZE), [2, 1, STATE_SIZE]);
    let state = [silence(), silence()];
    let previous = blank;
    let sinceMove = 0;
    const tokens: Array<{ piece: string; start: number; end: number }> = [];
    for (let step = 0; step < steps;) {
      const now = new Float32Array(size);
      for (let i = 0; i < size; i++) now[i] = sound[i * stride + step]!;
      const result = await decoder.run({
        encoder_outputs: new ort.Tensor('float32', now, [1, size, 1]),
        targets: new ort.Tensor('int32', [previous], [1, 1]),
        target_length: new ort.Tensor('int32', [1], [1]),
        input_states_1: state[0]!,
        input_states_2: state[1]!,
      });
      const scores = result['outputs']!.data as Float32Array;
      const token = indexOfMax(scores, 0, vocabulary.length);
      let move = indexOfMax(scores, vocabulary.length, scores.length);
      if (token !== blank) {
        const piece = vocabulary[token]!;
        if (!/^<.*>$/.test(piece)) {
          tokens.push({ piece, start: step * FRAME_S, end: (step + Math.max(move, 1)) * FRAME_S });
        }
        previous = token;
        state = [result['output_states_1'] as ort.Tensor, result['output_states_2'] as ort.Tensor] as typeof state;
        sinceMove++;
      }
      if (move === 0 && (token === blank || sinceMove >= MAX_TOKENS_PER_FRAME)) move = 1;
      if (move > 0) sinceMove = 0;
      step += move;
    }
    return toWords(tokens);
  }

  private async load(model: KnownModel, cacheDir = '.', onProgress?: (event: ProgressEvent) => void): Promise<void> {
    await this.dispose();
    await this.download(model, cacheDir, onProgress);
    console.log(`[parakeet] Loading model: ${model.repo}`);
    onProgress?.({ status: 'loading', model: model.repo });

    const { ParakeetFeatureExtractor } = await import('@huggingface/transformers') as unknown as Record<string, new (config: object) => unknown>;
    const file = (name: (typeof FILES)[number]) => join(cacheDir, model.repo, name);
    const open = (name: (typeof FILES)[number]) =>
      ort.InferenceSession.create(file(name), { executionProviders: ['cpu'], logSeverityLevel: 3 });
    this.loaded = {
      model,
      encoder: await open('encoder-model.int8.onnx'),
      decoder: await open('decoder_joint-model.int8.onnx'),
      // One "piece number" per line, in order.
      vocabulary: (await readFile(file('vocab.txt'), 'utf-8')).trimEnd().split('\n').map(line => line.slice(0, line.lastIndexOf(' '))),
      toFeatures: new ParakeetFeatureExtractor!({
        feature_size: 128, hop_length: 160, n_fft: 512, win_length: 400, preemphasis: 0.97, sampling_rate: SAMPLE_RATE,
      }),
    };
    console.log('[parakeet] Model loaded.');
  }

  async download(model: KnownModel, cacheDir = '.', onProgress?: (event: ProgressEvent) => void): Promise<void> {
    const dir = join(cacheDir, model.repo);
    for (const name of FILES) {
      const path = join(dir, name);
      if (await stat(path).catch(() => null)) continue;
      await mkdir(dir, { recursive: true });
      await removeAbandonedDownloads(dir);
      const response = await fetch(`https://huggingface.co/${model.repo}/resolve/${REVISION}/${name}`);
      if (!response.ok || !response.body) throw new Error(`Could not download ${name}: HTTP ${response.status}`);

      const total = Number(response.headers.get('content-length'));
      const partial = `${path}.${process.pid}.part`;
      let received = 0;
      let reported = -1;
      try {
        await pipe(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), async function* (source) {
          for await (const chunk of source as AsyncIterable<Uint8Array>) {
            received += chunk.length;
            const progress = total ? Math.floor(received / total * 100) : 0;
            if (total > 10_000_000 && progress !== reported) {
              onProgress?.({ status: 'downloading', model: model.repo, progress });
              reported = progress;
            }
            yield chunk;
          }
        }, createWriteStream(partial));
        if (total && received !== total) throw new Error(`Could not download ${name}: the connection was cut off`);
        await rename(partial, path); // so a file with this name is always complete
      } finally {
        await rm(partial, { force: true });
      }
    }
  }

  async dispose(): Promise<void> {
    await this.loaded?.encoder.release();
    await this.loaded?.decoder.release();
    this.loaded = null;
  }
}
