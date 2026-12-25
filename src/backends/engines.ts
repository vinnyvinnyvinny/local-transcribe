import { mkdir } from 'fs/promises';
import { join } from 'path';
import { isModelDownloaded, type KnownModel } from '../models.js';
import { ParakeetEngine } from './parakeet.js';
import type { SpeechEngine } from './types.js';
import { WhisperEngine } from './whisper.js';

export function createEngine(kind: KnownModel['engine']): SpeechEngine {
  return kind === 'parakeet' ? new ParakeetEngine() : new WhisperEngine();
}

export async function downloadModel(model: KnownModel, cacheDir: string): Promise<void> {
  // The Whisper library only logs a warning when it cannot save a model, so check before and after.
  const notSaved = () => new Error(
    `The model could not be saved to ${cacheDir}. Check that there is space, and permission to write there.`,
  );
  await mkdir(join(cacheDir, model.repo), { recursive: true }).catch(() => { throw notSaved(); });
  await createEngine(model.engine).download(model, cacheDir);
  if (!isModelDownloaded(model, cacheDir)) throw notSaved();
}
