import { existsSync, readdirSync } from 'fs';
import { join } from 'path';

export interface KnownModel {
  name: string;
  engine: 'whisper' | 'parakeet';
  /** Where it comes from on huggingface.co. Also its folder inside the cache. */
  repo: string;
  /** The exact version there, so that every download is the same. */
  revision: string;
  size_mb: number;
  /** Files that must all be there, by the start of their name. */
  files: string[];
  /** The only languages it knows, if it doesn't know all of LANGUAGES. */
  languages?: string[];
}

const whisper = (name: string, repo: string, revision: string, size_mb: number): KnownModel =>
  ({ name, engine: 'whisper', repo, revision, size_mb, files: ['encoder_model', 'decoder_model'] });

export const KNOWN_MODELS: KnownModel[] = [
  // The "_timestamped" files give word times without the encoder's huge attention tables.
  whisper('whisper-tiny', 'onnx-community/whisper-tiny_timestamped', '517244293732ee2d58139af5814231b7e6830a0d', 40),
  whisper('whisper-base', 'onnx-community/whisper-base_timestamped', '608c49e61301901684bc36cac8f74b95ff6b5a8e', 75),
  whisper('whisper-small', 'onnx-community/whisper-small_timestamped', '65caa70f294b46e1c33ff820aae6b16d048ab818', 240),
  whisper('whisper-medium', 'onnx-community/whisper-medium_timestamped', '9fe933aaa6b0244316eb961f36d33dfedf0c0b0c', 940),
  // There are none for this size. See tuneEncoder() in backends/whisper.ts.
  whisper('whisper-large', 'Xenova/whisper-large-v3', '67bf02d92b7754a1ff82a7f8545f8b8c378b2ef0', 1500),
  {
    name: 'parakeet-v3',
    engine: 'parakeet',
    repo: 'istupakov/parakeet-tdt-0.6b-v3-onnx',
    revision: '14bad591109f9512ad41f964d38c55b3c5d4a67e',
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
