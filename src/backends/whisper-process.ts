import { fork, type ChildProcess } from 'child_process';
import { rmSync } from 'fs';
import { mkdtemp, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { extname, join } from 'path';
import { fileURLToPath } from 'url';
import { modelByName } from '../models.js';
import { terminate } from '../sidecar/process.js';
import type { ModelInfo, ProgressEvent, TranscribeOptions, TranscriptionBackend, TranscriptResult } from './types.js';
import type { WorkerReply, WorkerRequest } from './whisper-worker.js';

// .ts when run through tsx, .js once built.
const WORKER = fileURLToPath(new URL(`./whisper-worker${extname(import.meta.url)}`, import.meta.url));

function run(
  child: ChildProcess,
  request: WorkerRequest,
  onProgress?: (event: ProgressEvent) => void,
): Promise<TranscriptResult | undefined> {
  return new Promise((resolve, reject) => {
    const settle = (finish: () => void) => {
      child.off('message', onMessage);
      child.off('exit', onExit);
      child.off('error', onError);
      finish();
    };
    const onMessage = (reply: WorkerReply) => {
      if (reply.type === 'progress') onProgress?.(reply.event);
      else if (reply.type === 'done') settle(() => resolve(reply.result));
      else settle(() => reject(new Error(reply.message)));
    };
    const onExit = (code: number | null, signal: string | null) => settle(() => reject(new Error(
      `Whisper stopped unexpectedly (${signal ?? `exit code ${code}`})${signal === 'SIGKILL' ? ' — it may have run out of memory' : ''}.`,
    )));
    const onError = (err: Error) => settle(() => reject(err));
    child.on('message', onMessage);
    child.on('exit', onExit);
    child.on('error', onError);
    child.send(request);
  });
}

/**
 * Whisper in a child process, so the HTTP server stays responsive while it works.
 * The process lives as long as the model should stay in memory: ending it is what unloads the model.
 * Callers must not overlap transcribe() calls.
 */
export class WhisperProcess implements TranscriptionBackend {
  private child: ChildProcess | null = null;
  private currentModel: string | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  async isAvailable(): Promise<boolean> {
    return true;
  }

  modelInfo(): ModelInfo {
    const known = this.currentModel ? modelByName(this.currentModel) : undefined;
    return { name: known?.name ?? 'whisper', xenova_id: known?.xenova_id ?? '', size_mb: known?.size_mb ?? 0 };
  }

  loadedModel(): string | null {
    return this.currentModel;
  }

  async transcribe(audio: Buffer, options: TranscribeOptions): Promise<TranscriptResult> {
    const { onProgress, modelTtl = 0, ...workerOptions } = options;
    this.clearIdleTimer();

    const dir = await mkdtemp(join(tmpdir(), 'transcribe-'));
    const deleteAudio = () => rmSync(dir, { recursive: true, force: true });
    process.once('exit', deleteAudio); // the service may be stopped mid-job
    try {
      const audioPath = join(dir, 'audio');
      await writeFile(audioPath, audio);
      const result = await run(this.ensureChild(), { type: 'transcribe', audioPath, options: workerOptions }, event => {
        if (event.status === 'transcribing') this.currentModel = options.model ?? null;
        onProgress?.(event);
      });
      return result!;
    } finally {
      process.off('exit', deleteAudio);
      deleteAudio();
      // Applies after failures too, so a failed job never leaves a model in memory.
      if (modelTtl === 0) await this.unload();
      else if (modelTtl > 0) this.scheduleUnload(modelTtl);
    }
  }

  /** Download a model in a separate process, so it can run alongside a transcription. */
  async pullModel(model: string, cacheDir?: string): Promise<void> {
    const child = fork(WORKER);
    try {
      await run(child, { type: 'pull', model, cacheDir });
    } finally {
      await terminate(child);
    }
  }

  async unload(): Promise<void> {
    this.clearIdleTimer();
    const child = this.child;
    this.child = null;
    this.currentModel = null;
    if (child) await terminate(child);
  }

  private ensureChild(): ChildProcess {
    if (this.child) return this.child;
    const child = fork(WORKER);
    child.on('exit', () => {
      if (this.child === child) {
        this.child = null;
        this.currentModel = null;
      }
    });
    this.child = child;
    return child;
  }

  private scheduleUnload(ttlSeconds: number): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      console.log(`[whisper] Idle for ${ttlSeconds}s — unloading model.`);
      void this.unload();
    }, ttlSeconds * 1000);
    this.idleTimer.unref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}
