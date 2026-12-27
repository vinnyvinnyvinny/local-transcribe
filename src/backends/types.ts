import type { KnownModel } from '../models.js';

export type ProgressEvent =
  | { status: 'queued' }
  | { status: 'downloading'; model: string; progress: number }
  | { status: 'loading'; model: string }
  | { status: 'transcribing'; partial?: string };

/** Everything heard so far that later audio won't change, unlike `partial` above. */
export interface SettledEvent {
  status: 'settled';
  text: string;
}

export interface WordTimestamp {
  word: string;
  start: number;
  end: number;
}

/** A few words shown together, such as one subtitle. */
export interface Phrase {
  text: string;
  start: number;
  end: number;
}

export interface TranscribeOptions {
  model?: string;
  language?: string;
  cacheDir?: string;
  /** Model TTL: 0=dispose immediately, N>0=keep-warm N seconds, -1=persistent */
  modelTtl?: number;
  /** Return word-level timestamps alongside the transcript. Forbidden on whisper-tiny. */
  wordTimestamps?: boolean;
  /** Return timed phrases alongside the transcript. */
  phrases?: boolean;
  /** Called with progress events during download, load, and transcription. */
  onProgress?: (event: ProgressEvent | SettledEvent) => void;
}

export interface DiarisedSegment {
  speaker: string;
  start: number;
  end: number;
  text: string;
  words?: WordTimestamp[];
}

export interface TranscriptResult {
  transcript: string;
  duration_ms: number;
  model_used: string;
  language: string;
  /** Per-word timestamps — present only when wordTimestamps was requested. */
  words?: WordTimestamp[];
  /** Timed phrases — present only when phrases was requested. */
  phrases?: Phrase[];
  /** Speaker-labelled segments — present only when diarize was requested. */
  segments?: DiarisedSegment[];
  /** Number of distinct speakers detected — present only when diarize was requested. */
  speakers_detected?: number;
}

/** A kind of speech model, running in the current process. */
export interface SpeechEngine {
  /** Keeps the model in memory afterwards, for the next call. Calls must not overlap. */
  transcribe(audioPath: string, options: TranscribeOptions): Promise<TranscriptResult>;
  download(model: KnownModel, cacheDir?: string): Promise<void>;
  dispose(): Promise<void>;
}
