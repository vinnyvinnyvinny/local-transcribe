// Runs Whisper in a child process (see whisper-process.ts). Inference blocks the thread it runs
// on, so in the main process it would stop the HTTP server from answering anything else.
import { WhisperBackend } from './whisper.js';
import type { ProgressEvent, TranscribeOptions, TranscriptResult } from './types.js';

export type WorkerRequest =
  | { type: 'transcribe'; audioPath: string; options: TranscribeOptions }
  | { type: 'pull'; model: string; cacheDir?: string };

export type WorkerReply =
  | { type: 'progress'; event: ProgressEvent }
  | { type: 'done'; result?: TranscriptResult }
  | { type: 'error'; message: string };

const backend = new WhisperBackend();
const reply = (message: WorkerReply) => { process.send?.(message); };

// The parent has gone away — do not outlive it.
process.on('disconnect', () => process.exit(0));

process.on('message', async (request: WorkerRequest) => {
  try {
    if (request.type === 'pull') {
      await backend.pullModel(request.model, request.cacheDir);
      reply({ type: 'done' });
      return;
    }
    const result = await backend.transcribe(request.audioPath, {
      ...request.options,
      onProgress: event => reply({ type: 'progress', event }),
    });
    reply({ type: 'done', result });
  } catch (err) {
    reply({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
});
