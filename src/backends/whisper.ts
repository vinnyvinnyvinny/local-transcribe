import { spawn } from 'child_process';
import { mkdir } from 'fs/promises';
import { createRequire } from 'module';
import { join } from 'path';
import type { TranscribeOptions, TranscriptResult, ProgressEvent, WordTimestamp } from './types.js';
import { LANGUAGES } from '../languages.js';
import { isModelDownloaded, modelByName } from '../models.js';

// ffmpeg-static is CJS — use createRequire to import it from an ESM project.
const _require = createRequire(import.meta.url);
const ffmpegBin: string = _require('ffmpeg-static');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Pipeline = any;

// Manual segmentation constants (Bug #1357 mitigation — bypasses library's internal
// time_offset accumulation which drifts silently for audio >30 min).
const SEGMENT_CORE_S = 600;   // 10 min of audio collected per segment
const LEAD_IN_S = 15;         // Prior audio fed to model before collection window (non-initial segments only)
const TRAIL_S = 15;           // Trailing audio fed to model after collection window; next segment picks it up
const WINDOW_SAMPLES = 30 * 16000; // Whisper hears 30 seconds at a time
const MANUAL_SEG_THRESHOLD_S = 1200; // Trigger at >20 min (conservative headroom above 30-min failure point)

// Error prefixes — caught by server to set appropriate HTTP status codes.
export const ERR_TINY_MODEL = 'WORD_TIMESTAMPS_TINY:';
export const ERR_BUG551 = 'WORD_TIMESTAMPS_BUG551:';
export const ERR_BAD_AUDIO = 'BAD_AUDIO:';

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

/** Loads and runs Whisper in the current process. The server uses it through WhisperProcess. */
export class WhisperBackend {
  private pipeline: Pipeline = null;
  private currentXenovaId: string | null = null;

  async transcribe(audioPath: string, options: TranscribeOptions): Promise<TranscriptResult> {
    const modelName = options.model ?? 'whisper-base';
    const known = modelByName(modelName);
    const xenovaId = known?.xenova_id ?? `Xenova/${modelName}`;
    const cacheDir = options.cacheDir;
    const requested = options.language ?? 'auto';
    const onProgress = options.onProgress;

    // Word timestamps: tiny model guard — fail fast before any expensive work.
    if (options.wordTimestamps && known?.name === 'whisper-tiny') {
      throw new Error(`${ERR_TINY_MODEL} whisper-tiny does not produce reliable word-level timestamps. Use whisper-base or larger.`);
    }

    const pcmData = await decodeAudioWithFfmpeg(audioPath);
    const durationSec = pcmData.length / 16000;
    const duration_ms = Math.round(durationSec * 1000);

    // Reuse the loaded pipeline if it's the same model; otherwise reload.
    if (!this.pipeline || this.currentXenovaId !== xenovaId) {
      await this.disposePipeline();
      this.pipeline = await loadPipeline(xenovaId, cacheDir, onProgress);
      this.currentXenovaId = xenovaId;
    } else {
      console.log(`[whisper] Reusing loaded model: ${xenovaId}`);
    }

    onProgress?.({ status: 'transcribing' });

    // Always tell the model which language to expect. Left to choose for itself, the library lets it
    // skip the instruction to transcribe, and most of the speech is lost.
    const language = requested === 'auto' ? await this.detectLanguage(pcmData) : requested;

    if (options.wordTimestamps && durationSec > MANUAL_SEG_THRESHOLD_S) {
      // Long audio: manual segmentation bypasses Bug #1357 (library offset accumulation drift).
      return this.transcribeLong(pcmData, modelName, language, durationSec, onProgress);
    }
    return this.transcribeSingle(pcmData, modelName, language, duration_ms, options);
  }

  private async transcribeSingle(
    pcm: Float32Array,
    modelName: string,
    language: string,
    duration_ms: number,
    options: TranscribeOptions,
  ): Promise<TranscriptResult> {
    const onProgress = options.onProgress;

    const pipelineOptions: Record<string, unknown> = {
      sampling_rate: 16000,
      task: 'transcribe',
      language,
      chunk_length_s: 30,
      stride_length_s: 5,
      // Hallucination loop mitigation: bans any 15-gram that has already appeared in
      // the current chunk's output. N=5 blocked "I" after "Yeah It Was Great" (the first
      // 5-gram [Yeah,It,Was,Great,I] prevented the identical continuation of the second
      // instance), causing the tail to be replaced with hallucinated "Great"s. N=15 requires
      // a 14-token matching prefix before any ban fires — fine for real repetition loops
      // (14+ identical consecutive tokens) but safe for short repeated phrases.
      no_repeat_ngram_size: 15,
    };

    if (onProgress) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      pipelineOptions['callback_function'] = (beams: any) => {
        const partial = this.partialText(beams?.[0]?.output_token_ids ?? []);
        if (partial) onProgress({ status: 'transcribing', partial });
      };
    }

    // Without time markers, Whisper often gives up after a word or two on a stretch of audio that
    // starts mid-sentence, losing up to 30 seconds of speech. So ask for them even when unused.
    pipelineOptions['return_timestamps'] = options.wordTimestamps ? 'word' : true;

    const result = await this.pipeline(pcm, pipelineOptions);
    const transcript = (result?.text ?? '').trim();
    const durationSec = pcm.length / 16000;

    if (!options.wordTimestamps) {
      return { transcript: collapseTranscriptLoops(transcript), duration_ms, model_used: modelName, language };
    }

    const raw = (result.chunks ?? []) as Array<{ text: string; timestamp: [number, number] }>;

    // Bug #551 guard: all timestamps equal is the known broken-output signature.
    if (raw.length > 1 && raw.every(w => w.timestamp?.[0] === raw[0].timestamp?.[0])) {
      throw new Error(`${ERR_BUG551} All word timestamps are equal — broken output. Try again or use chunk-level timestamps.`);
    }

    const { transcript: cleanTranscript, words } = finaliseWords(raw.map(w => ({
      word: w.text,
      start: w.timestamp?.[0] ?? 0,
      end: w.timestamp?.[1] ?? 0,
    })));

    return {
      transcript: cleanTranscript,
      duration_ms,
      model_used: modelName,
      language,
      words,
      // Tail-end drift: last few words of any multi-chunk audio (>30s) may be up to 5s early.
      // Root cause: Whisper pads the final chunk with silence; stride compensation doesn't fully account for it.
      timestamp_note: durationSec > 30
        ? 'Final words may be up to 5s early due to chunk padding — known Whisper limitation.'
        : undefined,
    };
  }

  /** The language spoken at the start, moving on if the first 30 seconds are unclear (silence, music). */
  private async detectLanguage(pcm: Float32Array): Promise<string> {
    const { model, processor, tokenizer } = this.pipeline;
    const { Tensor } = await import('@xenova/transformers');
    const [start] = tokenizer.model.convert_tokens_to_ids(['<|startoftranscript|>']);
    const codes = LANGUAGES.map(([code]) => code);
    const ids: number[] = tokenizer.model.convert_tokens_to_ids(codes.map(code => `<|${code}|>`));

    let best = { code: 'en', probability: 0 };
    for (let at = 0; at < Math.min(pcm.length, 3 * WINDOW_SAMPLES) && best.probability < 0.5; at += WINDOW_SAMPLES) {
      const { input_features } = await processor(pcm.subarray(at, at + WINDOW_SAMPLES));
      const { logits } = await model({
        input_features,
        decoder_input_ids: new Tensor('int64', BigInt64Array.from([BigInt(start)]), [1, 1]),
      });
      const heard = mostLikely(codes, ids.map(id => logits.data[id]));
      if (heard.probability > best.probability) best = heard;
    }
    console.log(`[whisper] Language: ${best.code} (${Math.round(best.probability * 100)}%)`);
    return best.code;
  }

  /** Text so far, without special tokens and time markers, which all come after the ordinary tokens. */
  private partialText(tokens: number[]): string {
    const { tokenizer } = this.pipeline;
    const [firstSpecial] = tokenizer.model.convert_tokens_to_ids(['<|endoftext|>']);
    const spoken = tokens.filter(t => t < firstSpecial);
    return spoken.length ? tokenizer.decode(spoken) : '';
  }

  private async transcribeLong(
    pcm: Float32Array,
    modelName: string,
    language: string,
    durationSec: number,
    onProgress?: (event: ProgressEvent) => void,
  ): Promise<TranscriptResult> {
    const sampleRate = 16000;
    const numSegments = Math.ceil(durationSec / SEGMENT_CORE_S);
    const allWords: WordTimestamp[] = [];

    console.log(`[whisper] Long audio (${durationSec.toFixed(0)}s) — manual segmentation: ${numSegments} segment(s) of ${SEGMENT_CORE_S}s`);

    for (let i = 0; i < numSegments; i++) {
      const isFirst = i === 0;
      const isLast = i === numSegments - 1;

      // Bilateral overlap design (Athena, 2026-06-21):
      // - Segment 0: no leading context available; window is [0, CORE+TRAIL].
      // - Segment N>0: 15s lead-in of prior audio for model conditioning; window is
      //   [N*CORE-LEAD_IN, N*CORE+CORE+TRAIL]. Words collected from relative≥LEAD_IN
      //   to ensure collected words fall within [N*CORE, (N+1)*CORE).
      // Future improvement (V2b): experiment with larger LEAD_IN values.
      const leadIn = isFirst ? 0 : LEAD_IN_S;
      const audioStartSec = i * SEGMENT_CORE_S - leadIn;
      const audioEndSec = Math.min(i * SEGMENT_CORE_S + SEGMENT_CORE_S + TRAIL_S, durationSec);

      const startSample = Math.floor(audioStartSec * sampleRate);
      const endSample = Math.min(Math.floor(audioEndSec * sampleRate), pcm.length);
      const segmentPcm = pcm.subarray(startSample, endSample);

      const accumulatedText = allWords.map(w => w.word).join('').trim();

      const segOpts: Record<string, unknown> = {
        sampling_rate: sampleRate,
        task: 'transcribe',
        language,
        chunk_length_s: 30,
        stride_length_s: 5,
        no_repeat_ngram_size: 15,
        return_timestamps: 'word',
      };

      if (onProgress) {
        // Emit accumulated prior-segments text + current segment partial for streaming clients.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        segOpts['callback_function'] = (beams: any) => {
          const segPartial = this.partialText(beams?.[0]?.output_token_ids ?? []);
          const display = accumulatedText ? accumulatedText + ' ' + segPartial : segPartial;
          if (display) onProgress({ status: 'transcribing', partial: display });
        };
      }

      console.log(`[whisper] Segment ${i + 1}/${numSegments}: ${audioStartSec.toFixed(0)}s–${audioEndSec.toFixed(0)}s (${leadIn > 0 ? leadIn + 's lead-in + ' : ''}${SEGMENT_CORE_S}s core)`);

      const segResult = await this.pipeline(segmentPcm, segOpts);

      const segWords = (segResult.chunks ?? []) as Array<{ text: string; timestamp: [number, number] }>;

      for (const w of segWords) {
        const relStart = w.timestamp?.[0] ?? 0;
        const relEnd = w.timestamp?.[1] ?? relStart;

        // Skip lead-in context words — they belong to the previous segment's output.
        if (relStart < leadIn) continue;
        // For non-last segments: skip trailing overlap — picked up by next segment's lead-in.
        if (!isLast && relStart >= leadIn + SEGMENT_CORE_S) continue;

        // Absolute time = relative position within segment audio - lead-in offset + segment start.
        const absStart = relStart - leadIn + i * SEGMENT_CORE_S;
        const absEnd = relEnd - leadIn + i * SEGMENT_CORE_S;

        allWords.push({ word: w.text, start: absStart, end: absEnd });
      }
    }

    // Build the transcript from the de-overlapped words. Each segment's raw text also covers
    // its lead-in and trailing overlap, so joining those would repeat ~30s at every boundary.
    const { transcript, words } = finaliseWords(allWords);

    // Bug #551 guard on the merged output.
    if (words.length > 1 && words.every(w => w.start === words[0].start)) {
      throw new Error(`${ERR_BUG551} All word timestamps are equal — broken output from the model.`);
    }

    return {
      transcript,
      duration_ms: Math.round(durationSec * 1000),
      model_used: modelName,
      language,
      words,
      segmented: true,
      // Tail-end drift (within each segment's final chunk) is contained to the last few words
      // of each 10-min window — correct for 99%+ of content.
      timestamp_note: 'Final words of each 10-minute segment may be up to 5s early due to chunk padding — known Whisper limitation.',
    };
  }

  /**
   * Download a model to cache without returning a transcript.
   * Always disposes after download.
   */
  async pullModel(modelName: string, cacheDir?: string): Promise<void> {
    const known = modelByName(modelName);
    const xenovaId = known?.xenova_id ?? `Xenova/${modelName}`;
    // The library only logs a warning when it cannot save a model, so check before and after.
    const notSaved = () => new Error(
      `The model could not be saved to ${cacheDir}. Check that there is space, and permission to write there.`,
    );
    if (cacheDir) await mkdir(join(cacheDir, xenovaId), { recursive: true }).catch(() => { throw notSaved(); });
    const tmp = await loadPipeline(xenovaId, cacheDir);
    await disposePipelineInstance(tmp);
    if (known && cacheDir && !isModelDownloaded(known, cacheDir)) throw notSaved();
  }

  private async disposePipeline(): Promise<void> {
    if (!this.pipeline) return;
    await disposePipelineInstance(this.pipeline);
    this.pipeline = null;
    this.currentXenovaId = null;
  }
}

async function disposePipelineInstance(pipeline: Pipeline): Promise<void> {
  try {
    const model = pipeline.model;
    if (model) {
      for (const key of Object.keys(model)) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const val = (model as any)[key];
        if (val && typeof val.dispose === 'function') {
          await val.dispose();
        } else if (val?.handler && typeof val.handler.dispose === 'function') {
          await val.handler.dispose();
        }
      }
    }
  } catch {
    // Disposal errors are non-fatal — memory may still be reclaimed by GC.
  }
  console.log('[whisper] Pipeline disposed.');
}

/**
 * For every 30 seconds of audio, the encoder also returns its attention tables: 3.4 GB of them for
 * whisper-medium, 5.8 GB for whisper-large. Nothing uses them, so ask only for the result.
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
    if (last?.audio.length === audio.length && last.audio.every((x, i) => x === audio[i])) return last.output;
    last = null;
    const output = await run(input, ['last_hidden_state']);
    last = { audio, output };
    return output;
  };
}

async function loadPipeline(...args: Parameters<typeof createPipeline>): Promise<Pipeline> {
  const pipe = await createPipeline(...args);
  tuneEncoder(pipe.model.session);
  return pipe;
}

async function createPipeline(
  xenovaId: string,
  cacheDir?: string,
  onProgress?: (event: ProgressEvent) => void,
): Promise<Pipeline> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const transformers = await import('@xenova/transformers') as any;
  const { pipeline, env } = transformers;

  if (cacheDir) {
    env.cacheDir = cacheDir;
  }

  console.log(`[whisper] Loading model: ${xenovaId}`);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const progressCallback = (progress: any) => {
    if (!onProgress) return;
    const s: string = progress?.status ?? '';
    if (s === 'download' || s === 'downloading' || s === 'progress') {
      onProgress({ status: 'downloading', model: xenovaId, progress: Math.round(progress?.progress ?? 0) });
    } else if (s === 'initiate' || s === 'loading' || s === 'loaded' || s === 'ready') {
      onProgress({ status: 'loading', model: xenovaId });
    }
  };

  const pipe = await pipeline('automatic-speech-recognition', xenovaId, { progress_callback: progressCallback });
  console.log('[whisper] Model loaded.');
  return pipe;
}

async function decodeAudioWithFfmpeg(audioPath: string): Promise<Float32Array> {
  return new Promise((resolve, reject) => {
    const ff = spawn(ffmpegBin, [
      '-hide_banner',
      '-loglevel', 'error',
      '-i', audioPath,
      '-ar', '16000',
      '-ac', '1',
      '-f', 'f32le',
      'pipe:1',
    ]);

    const chunks: Buffer[] = [];

    ff.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    ff.stderr.on('data', (data: Buffer) => {
      const msg = data.toString().trim();
      if (msg) console.error('[ffmpeg]', msg);
    });

    ff.on('error', (err) => {
      reject(new Error(`ffmpeg spawn failed: ${err.message}`));
    });

    ff.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`${ERR_BAD_AUDIO} The file could not be read as audio.`));
        return;
      }
      const raw = Buffer.concat(chunks);
      if (raw.byteLength === 0) {
        reject(new Error(`${ERR_BAD_AUDIO} The file contains no audio.`));
        return;
      }
      const pcm = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
      resolve(pcm);
    });
  });
}
