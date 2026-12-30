import { fork, type ChildProcess } from 'child_process';
import { rmSync } from 'fs';
import { mkdtemp, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { extname, join } from 'path';
import { fileURLToPath } from 'url';
import { terminate } from '../sidecar/process.js';
import type { ProgressEvent, SettledEvent, TranscribeOptions, TranscriptResult } from './types.js';
import type { WorkerReply, WorkerRequest } from './speech-worker.js';

// .ts when run through tsx, .js once built.
const WORKER = fileURLToPath(new URL(`./speech-worker${extname(import.meta.url)}`, import.meta.url));

function forkWorker(): ChildProcess {
  // ONNX Runtime otherwise sends usage events to Microsoft. It must be told before it loads.
  return fork(WORKER, { env: { ...process.env, ORT_DISABLE_TELEMETRY: '1' } });
}

function run(
  child: ChildProcess,
  request: WorkerRequest,
  onProgress?: (event: ProgressEvent | SettledEvent) => void,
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
      `The speech model stopped unexpectedly (${signal ?? `exit code ${code}`})${signal === 'SIGKILL' ? ' — it may have run out of memory' : ''}.`,
    )));
    const onError = (err: Error) => settle(() => reject(err));
    child.on('message', onMessage);
    child.on('exit', onExit);
    child.on('error', onError);
    child.send(request);
  });
}

/**
 * A speech model in a child process, so the HTTP server stays responsive while it works.
 * The process lives as long as the model should stay in memory: ending it is what unloads the model.
 * Callers must not overlap transcribe() calls.
 */
export class SpeechProcess {
  private child: ChildProcess | null = null;
  private currentModel: string | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  loadedModel(): string | null {
    return this.currentModel;
  }

  /** @param signal stops the work, by ending the process. The next job then has to load the model again. */
  async transcribe(audio: Buffer, options: TranscribeOptions & { model: string }, signal?: AbortSignal): Promise<TranscriptResult> {
    const { onProgress, modelTtl = 0, ...workerOptions } = options;
    this.clearIdleTimer();
    const stop = () => { if (this.child) void terminate(this.child); };

    const dir = await mkdtemp(join(tmpdir(), 'transcribe-'));
    const deleteAudio = () => rmSync(dir, { recursive: true, force: true });
    process.once('exit', deleteAudio); // the service may be stopped mid-job
    try {
      const audioPath = join(dir, 'audio');
      await writeFile(audioPath, audio);
      signal?.throwIfAborted();
      signal?.addEventListener('abort', stop, { once: true });
      const result = await run(this.ensureChild(), { type: 'transcribe', audioPath, options: workerOptions }, event => {
        if (event.status === 'transcribing') this.currentModel = options.model;
        onProgress?.(event);
      });
      return result!;
    } finally {
      signal?.removeEventListener('abort', stop);
      process.off('exit', deleteAudio);
      deleteAudio();
      // Applies after failures too, so a failed job never leaves a model in memory.
      if (modelTtl === 0) await this.unload();
      else if (modelTtl > 0) this.scheduleUnload(modelTtl);
    }
  }

  /** Download a model in a separate process, so it can run alongside a transcription. */
  async pullModel(model: string, cacheDir: string): Promise<void> {
    const child = forkWorker();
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
    const child = forkWorker();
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
      console.log(`[server] Idle for ${ttlSeconds}s — unloading model.`);
      void this.unload();
    }, ttlSeconds * 1000);
    this.idleTimer.unref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}
