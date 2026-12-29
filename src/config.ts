import { cosmiconfig } from 'cosmiconfig';
import { homedir } from 'os';
import { join } from 'path';
import { readKeys } from './access-level.js';
import { languageCode } from './languages.js';
import { KNOWN_MODELS, modelByName } from './models.js';

export interface ServiceConfig {
  port: number;
  default_model: string;
  cache_dir: string;
  language: string;
  /**
   * Model memory lifecycle:
   *  0   — ephemeral (default): dispose immediately after each request
   *  N>0 — keep-warm: keep model loaded for N seconds of inactivity, then dispose
   * -1   — persistent: never auto-dispose; requires explicit POST /models/unload
   */
  model_ttl: number;
  /** Whether to download the default model at startup, if it isn't there. */
  auto_download: boolean;
  /** HuggingFace token for pyannote model download. */
  hf_token?: string;
  /** Port the pyannote sidecar listens on (default: 9001). */
  sidecar_port?: number;
  /** Extra host names the service may be reached by, or called from by a web page. */
  allowed_hosts: string[];
  /** If set, every request except for the page and /health needs it. Only read from the environment. */
  api_key: string | null;
  /** If set, this key can use only the requests that change nothing. Only read from the environment. */
  read_api_key: string | null;
  /** Keys that local-ai-kit shares between its services. They work beside the two above. */
  shared_api_key: string | null;
  shared_read_api_key: string | null;
}

/** A whole number of at least `min`, or undefined if the text is anything else. */
export function wholeNumber(text: string, min: number, max = Number.MAX_SAFE_INTEGER): number | undefined {
  const value = /^-?\d+$/.test(text.trim()) ? Number(text) : NaN;
  return value >= min && value <= max ? value : undefined;
}

/** Settings from the environment. Unset and empty variables are left out, so they override nothing. */
function fromEnvironment(): Partial<ServiceConfig> {
  const read = <T>(name: string, parse: (text: string) => T | undefined, expected: string): T | undefined => {
    const text = process.env[name];
    if (!text) return undefined;
    const value = parse(text);
    if (value === undefined) throw new Error(`${name} is "${text}", but must be ${expected}.`);
    return value;
  };
  const port = (text: string) => wholeNumber(text, 0, 65535);

  const settings: Partial<ServiceConfig> = {
    port: read('PORT', port, 'a port number'),
    default_model: read('WHISPER_MODEL', t => modelByName(t)?.name, `one of ${KNOWN_MODELS.map(m => m.name).join(', ')}`),
    cache_dir: process.env['WHISPER_CACHE_DIR'] || undefined,
    language: read('WHISPER_LANGUAGE', languageCode, 'a language code such as en, or auto'),
    model_ttl: read('MODEL_TTL', t => wholeNumber(t, -1), 'a number of seconds, or -1 to never unload'),
    auto_download: read('AUTO_DOWNLOAD', t => ({ true: true, false: false })[t], 'true or false'),
    hf_token: process.env['HF_TOKEN'] || undefined,
    sidecar_port: read('SIDECAR_PORT', port, 'a port number'),
    allowed_hosts: process.env['ALLOWED_HOSTS']?.split(',').map(h => h.trim()).filter(Boolean),
  };
  if (!settings.allowed_hosts?.length) delete settings.allowed_hosts;
  return Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined));
}

const DEFAULT_CONFIG: ServiceConfig = {
  port: 9876,
  default_model: 'parakeet-v3',
  cache_dir: join(homedir(), '.transcribe', 'models'),
  // The old name for WHISPER_LANGUAGE. Many Linux systems use it for their own locale settings, such
  // as "en_GB:en", so it only counts when it is a plain language code and nothing else sets one.
  language: languageCode(process.env['LANGUAGE'] ?? '') ?? 'auto',
  model_ttl: 0,
  auto_download: false,
  allowed_hosts: [],
  api_key: null,
  read_api_key: null,
  shared_api_key: null,
  shared_read_api_key: null,
};

export const CONFIG_PATH = join(homedir(), '.transcribe', 'config.json');

/** Environment variables take precedence over the config file, which takes precedence over defaults. */
export async function loadConfig(): Promise<ServiceConfig> {
  // Create a fresh explorer each call so cosmiconfig doesn't serve a stale cache.
  // This satisfies the requirement: model changes take effect on the next request
  // without restarting the service.
  const explorer = cosmiconfig('transcribe');
  let file: Partial<ServiceConfig> = {};
  try {
    file = (await explorer.load(CONFIG_PATH))?.config ?? {};
  } catch {
    // Config file absent or unreadable — use defaults.
  }
  // Not from the file: that is read for every request, so a mistake in it would remove the keys.
  const keys = readKeys(process.env);
  return { ...DEFAULT_CONFIG, ...file, ...fromEnvironment(), api_key: keys.apiKey, read_api_key: keys.readApiKey, shared_api_key: keys.sharedApiKey, shared_read_api_key: keys.sharedReadApiKey };
}
