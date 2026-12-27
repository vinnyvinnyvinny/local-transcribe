// Runs the speech models in a child process (see speech-process.ts). Inference would otherwise hold
// up the HTTP server, and ending the process is what frees a model's memory.
import { modelByName, type KnownModel } from '../models.js';
import { createEngine, downloadModel } from './engines.js';
import type { ProgressEvent, SettledEvent, SpeechEngine, TranscribeOptions, TranscriptResult } from './types.js';

export type WorkerRequest =
  | { type: 'transcribe'; audioPath: string; options: TranscribeOptions & { model: string } }
  | { type: 'pull'; model: string; cacheDir: string };

export type WorkerReply =
  | { type: 'progress'; event: ProgressEvent | SettledEvent }
  | { type: 'done'; result?: TranscriptResult }
  | { type: 'error'; message: string };

let current: { kind: KnownModel['engine']; engine: SpeechEngine } | null = null;
const reply = (message: WorkerReply) => { process.send?.(message); };

// The parent has gone away — do not outlive it.
process.on('disconnect', () => process.exit(0));

process.on('message', async (request: WorkerRequest) => {
  try {
    const name = request.type === 'pull' ? request.model : request.options.model;
    const model = modelByName(name);
    if (!model) throw new Error(`Unknown model: ${name}`);

    if (request.type === 'pull') {
      await downloadModel(model, request.cacheDir);
      reply({ type: 'done' });
      return;
    }
    if (current?.kind !== model.engine) {
      await current?.engine.dispose(); // only one model stays in memory
      current = { kind: model.engine, engine: createEngine(model.engine) };
    }
    const result = await current.engine.transcribe(request.audioPath, {
      ...request.options,
      onProgress: event => reply({ type: 'progress', event }),
    });
    reply({ type: 'done', result });
  } catch (err) {
    reply({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
});
