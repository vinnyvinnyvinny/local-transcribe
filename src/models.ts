import { existsSync, readdirSync } from 'fs';
import { join } from 'path';

export interface KnownModel {
  name: string;
  engine: 'whisper' | 'parakeet';
  /** Where it comes from on huggingface.co. Also its folder inside the cache. */
  repo: string;
  size_mb: number;
  /** Files that must all be there, by the start of their name. */
  files: string[];
  /** The only languages it knows, if it doesn't know all of LANGUAGES. */
  languages?: string[];
}

const whisper = (name: string, repo: string, size_mb: number): KnownModel =>
  ({ name, engine: 'whisper', repo, size_mb, files: ['encoder_model', 'decoder_model'] });

export const KNOWN_MODELS: KnownModel[] = [
  // The "_timestamped" files give word times without the encoder's huge attention tables.
  whisper('whisper-tiny', 'onnx-community/whisper-tiny_timestamped', 40),
  whisper('whisper-base', 'onnx-community/whisper-base_timestamped', 75),
  whisper('whisper-small', 'onnx-community/whisper-small_timestamped', 240),
  whisper('whisper-medium', 'onnx-community/whisper-medium_timestamped', 940),
  // There are none for this size. See tuneEncoder() in backends/whisper.ts.
  whisper('whisper-large', 'Xenova/whisper-large-v3', 1500),
  {
    name: 'parakeet-v3',
    engine: 'parakeet',
    repo: 'istupakov/parakeet-tdt-0.6b-v3-onnx',
    size_mb: 630,
    files: ['encoder-model', 'decoder_joint-model', 'vocab'],
    languages: [
      'bg', 'cs', 'da', 'de', 'el', 'en', 'es', 'et', 'fi', 'fr', 'hr', 'hu', 'it',
      'lt', 'lv', 'mt', 'nl', 'pl', 'pt', 'ro', 'ru', 'sk', 'sl', 'sv', 'uk',
    ],
  },
];

/** Also accepts the full name of a Whisper model, such as whisper-large-v3. */
export function modelByName(name: string): KnownModel | undefined {
  return KNOWN_MODELS.find(m => m.name === name || m.repo === `Xenova/${name}`);
}

export function isModelDownloaded(model: KnownModel, cacheDir: string): boolean {
  const dir = join(cacheDir, model.repo);
  try {
    if (!existsSync(dir)) return false;
    // Files get these names only once complete, but an interrupted download can leave some missing.
    const present = (readdirSync(dir, { recursive: true }) as string[])
      .filter(f => /\.(onnx|txt)$/.test(f))
      .map(f => f.split(/[\\/]/).at(-1)!);
    return model.files.every(start => present.some(f => f.startsWith(start)));
  } catch {
    return false;
  }
}
