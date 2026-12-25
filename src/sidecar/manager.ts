import { join } from 'path';
import { PythonSidecar } from './process.js';

export type DiarisationStatus =
  | 'ready'
  | 'not_setup'
  | 'python_missing'
  | 'token_missing'
  | 'starting'
  | 'error';

export interface DiarisationSegment {
  speaker: string;
  start: number;
  end: number;
}

export interface DiarizeResponse {
  segments: DiarisationSegment[];
  speakers_detected: number;
}

const DIARIZE_TIMEOUT_MS = 3_600_000; // 60 minutes

export class PyannoteSidecar extends PythonSidecar {
  /** A setup problem that restarting cannot fix. */
  private setupProblem: 'python_missing' | 'token_missing' | null = null;

  constructor(port = 9001, private readonly hfToken?: string) {
    super('pyannote', 'server.py', port);
  }

  getStatus(): DiarisationStatus {
    if (this.state === 'error' && this.setupProblem) return this.setupProblem;
    return this.state === 'stopped' ? 'not_setup' : this.state;
  }

  protected override onPythonMissing(): void {
    this.setupProblem = 'python_missing';
  }

  protected override launchOptions() {
    const token = this.hfToken ?? process.env['HF_TOKEN'];
    if (!token) {
      this.setupProblem = 'token_missing';
      throw new Error('HuggingFace token is missing');
    }
    this.setupProblem = null;
    const modelDir = process.env['PYANNOTE_CACHE_DIR'] ?? join(process.env['HOME'] ?? '~', '.transcribe', 'pyannote-models');
    return { args: ['--model-dir', modelDir], env: { HF_TOKEN: token } };
  }

  /**
   * Send audio to the sidecar for diarisation.
   * @param audioBuffer Raw audio file bytes.
   * @param numSpeakers Optional speaker count hint.
   */
  async diarize(audioBuffer: Buffer, numSpeakers?: number): Promise<DiarizeResponse> {
    const path = numSpeakers !== undefined
      ? `/diarize?num_speakers=${encodeURIComponent(String(numSpeakers))}`
      : '/diarize';
    return JSON.parse(await this.post(path, audioBuffer, DIARIZE_TIMEOUT_MS)) as DiarizeResponse;
  }
}
