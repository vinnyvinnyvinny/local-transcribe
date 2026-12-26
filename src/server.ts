import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { Mutex } from 'async-mutex';
import { loadConfig, wholeNumber } from './config.js';
import { languageCode } from './languages.js';
import { KNOWN_MODELS, modelByName, isModelDownloaded } from './models.js';
import { refusalReason } from './access.js';
import { SpeechProcess } from './backends/speech-process.js';
import type { ProgressEvent } from './backends/types.js';
import { ERR_BAD_AUDIO } from './audio.js';
import { ERR_BUG551, ERR_TINY_MODEL } from './backends/whisper.js';
import { PyannoteSidecar } from './sidecar/manager.js';
import { alignWordsToDiarisation } from './diarize.js';
import { UI_HTML } from './ui.js';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));

let version = '1.0.0';
try {
  const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8'));
  version = pkg.version;
} catch { /* ignore */ }

const speech = new SpeechProcess();
const mutex = new Mutex();

// Pyannote sidecar singleton — instantiated lazily on first diarize request.
let sidecar: PyannoteSidecar | null = null;

function getSidecar(port: number, hfToken?: string): PyannoteSidecar {
  if (!sidecar) {
    sidecar = new PyannoteSidecar(port, hfToken);
  }
  return sidecar;
}

// Jobs and downloads run side by side, except when both need the same model's files.
let activeJob: { model: string; done: Promise<void> } | null = null;

// In-progress and failed downloads, surfaced by GET /models.
const pulls = new Map<string, Promise<void>>();
const pullErrors = new Map<string, string>();
const pullLock = new Mutex(); // one download at a time

function startPull(name: string, download: () => Promise<void>): void {
  pullErrors.delete(name);
  const done = pullLock
    .runExclusive(async () => {
      while (activeJob?.model === name) await activeJob.done;
      await download();
      console.log(`[server] Pull complete: ${name}`);
    })
    .catch((err: unknown) => {
      console.error(`[server] Pull failed for ${name}:`, err);
      pullErrors.set(name, err instanceof Error ? err.message : String(err));
    })
    .finally(() => { pulls.delete(name); });
  pulls.set(name, done);
}

const KEEP_ALIVE_MS = 15_000;

// Global service status — updated during each transcription request.
// Since the mutex serialises all requests, this reflects the request being worked on.
type ServiceStatus = { status: 'idle' } | ProgressEvent;
let serviceStatus: ServiceStatus = { status: 'idle' };
let waitingCount = 0;

function sseEvent(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

const MAX_UPLOAD_BYTES = 500 * 1024 * 1024; // 500 MB

export function createServer({ maxUploadBytes = MAX_UPLOAD_BYTES }: { maxUploadBytes?: number } = {}) {
  const server = Fastify({ logger: false });
  server.register(multipart, { limits: { fileSize: maxUploadBytes } });

  server.addHook('onRequest', async (request, reply) => {
    const { allowed_hosts } = await loadConfig();
    const refusal = refusalReason(request.headers.host, request.headers.origin, allowed_hosts);
    if (refusal) return reply.status(403).send({ error: refusal, code: 'forbidden' });
  });

  server.get('/', async (request, reply) => {
    reply.type('text/html');
    return UI_HTML;
  });

  server.get('/health', async () => {
    const config = await loadConfig();
    // This endpoint is unauthenticated — never return the HuggingFace token.
    const { hf_token: _hfToken, ...publicConfig } = config;
    const sc = getSidecar(config.sidecar_port ?? 9001, config.hf_token);
    const scStatus = sc.getStatus();

    return {
      status: 'ok',
      version,
      loaded_model: speech.loadedModel(),
      config: publicConfig,
      diarization: {
        available: scStatus === 'ready',
        status: scStatus,
        sidecar_pid: sc.getSidecarPid(),
      },
    };
  });

  server.get('/status', async () => {
    return { ...serviceStatus, queue_depth: waitingCount };
  });

  server.get('/models', async () => {
    const config = await loadConfig();
    const loadedModel = speech.loadedModel();
    const models = KNOWN_MODELS.map(m => ({
      name: m.name,
      size_mb: m.size_mb,
      languages: m.languages ?? null,
      downloaded: isModelDownloaded(m, config.cache_dir),
      downloading: pulls.has(m.name),
      download_error: pullErrors.get(m.name) ?? null,
      loaded: m.name === loadedModel,
    }));
    return { default: config.default_model, models };
  });

  server.post('/models/unload', async (request, reply) => {
    // Wait for the current job rather than pulling the model out from under it.
    const loadedModel = await mutex.runExclusive(async () => {
      const loaded = speech.loadedModel();
      if (loaded) await speech.unload();
      return loaded;
    });
    if (!loadedModel) {
      return reply.status(200).send({ status: 'not_loaded', message: 'No model is currently loaded.' });
    }
    return { status: 'unloaded', model: loadedModel };
  });

  server.post('/models/:name/pull', async (request, reply) => {
    const { name: requested } = request.params as { name: string };
    const config = await loadConfig();

    const known = modelByName(requested);
    if (!known) {
      return reply.status(404).send({ error: `Unknown model: ${requested}` });
    }
    const { name } = known;
    if (pulls.has(name)) {
      return reply.status(202).send({ status: 'already_downloading', model: name });
    }
    if (isModelDownloaded(known, config.cache_dir)) {
      return reply.status(200).send({ status: 'already_downloaded', model: name });
    }

    startPull(name, () => speech.pullModel(known.name, config.cache_dir));
    return reply.status(202).send({ status: 'downloading', model: name });
  });

  server.post('/transcribe', async (request, reply) => {
    const noFile = () => reply.status(400).send({
      error: 'No audio file provided. Send it as multipart form data, e.g. curl -F "audio=@file.mp3".',
      code: 'no_file',
    });
    if (!request.isMultipart()) return noFile();
    const data = await request.file();
    if (!data) return noFile();

    const config = await loadConfig();

    // Per-request overrides via query params
    // A parameter given twice arrives as a list; use the last, as if it replaced the others.
    const query = Object.fromEntries(Object.entries(request.query as Record<string, string | string[]>)
      .map(([key, value]) => [key, Array.isArray(value) ? value.at(-1)! : value])) as Record<string, string>;
    const invalid = (parameter: string, expected: string) => reply.status(400).send({
      error: `Invalid ${parameter}: "${query[parameter] || 'from config.json'}". It must be ${expected}.`,
      code: 'invalid_parameter',
    });
    const language = languageCode(query['language'] || config.language);
    if (!language) return invalid('language', 'a language code such as en, or auto');
    const wantsStream = query['stream'] === 'true';
    const wantsWordTimestamps = query['timestamps'] === 'word';
    const wantsDiarize = query['diarize'] === 'true';
    const numSpeakers = query['num_speakers'] ? wholeNumber(query['num_speakers'], 1) : undefined;
    if (query['num_speakers'] && numSpeakers === undefined) return invalid('num_speakers', 'a whole number of at least 1');
    const modelTtl = query['model_ttl'] ? wholeNumber(query['model_ttl'], -1) : config.model_ttl;
    if (modelTtl === undefined) return invalid('model_ttl', 'a number of seconds, or -1 to never unload');

    const requestedModel = query['model'] || config.default_model;
    const model = modelByName(requestedModel);
    if (!model) {
      return reply.status(400).send({ error: `Unknown model: ${requestedModel}. Use GET /models to list available models.` });
    }
    const modelName = model.name;
    if (language !== 'auto' && model.languages && !model.languages.includes(language)) {
      return reply.status(400).send({
        error: `${modelName} does not support this language: ${language}. Use a Whisper model, such as ?model=whisper-medium, or one of: ${model.languages.join(', ')}.`,
        code: 'unsupported_language',
      });
    }
    if ((wantsWordTimestamps || wantsDiarize) && modelName === 'whisper-tiny') {
      return reply.status(400).send({
        error: 'whisper-tiny does not support word-level timestamps. Use whisper-base or larger.',
        code: 'model_too_small',
      });
    }
    if (wantsDiarize) {
      const scStatus = getSidecar(config.sidecar_port ?? 9001, config.hf_token).getStatus();
      // Only refuse early for problems that starting the sidecar cannot fix.
      if (scStatus === 'python_missing' || scStatus === 'token_missing') {
        return reply.status(503).send({
          error: 'Diarisation is not set up. Run: transcribe diarize-setup',
          diarization_status: scStatus,
        });
      }
    }

    const chunks: Buffer[] = [];
    for await (const chunk of data.file) {
      chunks.push(chunk);
    }
    // The multipart parser cuts the stream off at the limit without raising an error here.
    if (data.file.truncated) {
      return reply.status(413).send({
        error: `Audio file is too large. The maximum is ${Math.floor(maxUploadBytes / (1024 * 1024))} MB.`,
        code: 'file_too_large',
      });
    }
    const audioBuffer = Buffer.concat(chunks);

    if (audioBuffer.length === 0) {
      return reply.status(400).send({ error: 'Empty audio file' });
    }

    // Set up SSE response headers before acquiring the mutex so the client receives
    // a connection immediately — including a queued event if other requests are ahead.
    if (wantsStream) {
      reply.raw.setHeader('Content-Type', 'text/event-stream');
      reply.raw.setHeader('Cache-Control', 'no-cache');
      reply.raw.setHeader('Connection', 'keep-alive');
      if (mutex.isLocked()) {
        reply.raw.write(sseEvent({ status: 'queued' }));
      }
    }

    const emit = (event: ProgressEvent) => {
      serviceStatus = event;
      if (wantsStream) {
        reply.raw.write(sseEvent(event));
      }
    };

    // Comments are ignored by SSE clients, but stop idle timeouts during long silent stretches.
    const keepAlive = wantsStream
      ? setInterval(() => reply.raw.write(': keep-alive\n\n'), KEEP_ALIVE_MS)
      : undefined;

    /** Send the final response, as the last SSE event or as plain JSON. */
    const respond = (code: number, payload: object) => {
      if (!wantsStream) return reply.status(code).send(payload);
      reply.raw.write(sseEvent({ status: code === 200 ? 'complete' : 'error', ...payload }));
      reply.raw.end();
      return reply;
    };

    waitingCount++;
    const release = await mutex.acquire();
    waitingCount--;

    let jobDone!: () => void;
    try {
      await pulls.get(modelName);
      activeJob = { model: modelName, done: new Promise(resolve => { jobDone = resolve; }) };

      const sc = wantsDiarize ? getSidecar(config.sidecar_port ?? 9001, config.hf_token) : null;
      if (sc) {
        try {
          await sc.ensureReady();
        } catch (err) {
          return respond(503, {
            error: 'Diarisation could not start. If you have not set it up yet, run: transcribe diarize-setup',
            detail: err instanceof Error ? err.message : String(err),
            diarization_status: sc.getStatus(),
          });
        }
      }

      const result = await speech.transcribe(audioBuffer, {
        model: modelName,
        language,
        cacheDir: config.cache_dir,
        modelTtl,
        wordTimestamps: wantsWordTimestamps || wantsDiarize,
        onProgress: emit,
      });
      if (!sc || !result.words?.length) return respond(200, result);

      const diarizeResult = await sc.diarize(audioBuffer, numSpeakers);
      return respond(200, {
        ...result,
        segments: alignWordsToDiarisation(result.words, diarizeResult.segments, wantsWordTimestamps),
        speakers_detected: diarizeResult.speakers_detected,
      });

    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith(ERR_BAD_AUDIO)) {
        return respond(400, { error: message.replace(ERR_BAD_AUDIO + ' ', ''), code: 'invalid_audio' });
      }
      console.error('[server] Transcription error:', err);

      // Word timestamp specific errors — surfaced with distinct codes.
      if (message.startsWith(ERR_TINY_MODEL)) {
        return respond(400, { error: message.replace(ERR_TINY_MODEL + ' ', ''), code: 'model_too_small' });
      }
      if (message.startsWith(ERR_BUG551)) {
        return respond(500, { error: message.replace(ERR_BUG551 + ' ', ''), code: 'timestamp_error' });
      }
      if (wantsStream) return respond(500, { error: message });

      if (message.includes('offline') || message.includes('ENOTFOUND') || message.includes('ECONNREFUSED')) {
        return respond(503, {
          error: 'Model not downloaded and network is unavailable. Download the model first with: transcribe pull ' + modelName,
        });
      }
      return respond(500, { error: 'Transcription failed', detail: message });
    } finally {
      clearInterval(keepAlive);
      serviceStatus = { status: 'idle' };
      activeJob = null;
      jobDone?.();
      release();
    }
  });

  return server;
}

export async function startServer(port?: number): Promise<void> {
  const config = await loadConfig();
  const listenPort = port ?? config.port;
  const server = createServer();

  // Take the child processes down too — otherwise they keep running and hold their ports.
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.log('[server] Shutting down');
    await Promise.all([speech.unload(), sidecar?.stop()]);
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  // A container must listen on all interfaces for its published port to work; otherwise loopback only.
  const host = process.env['HOST'] || (process.env['DOCKER_ENV'] === '1' ? '0.0.0.0' : '127.0.0.1');
  await server.listen({ port: listenPort, host });
  console.log(`[server] Transcription service listening on http://${host}:${listenPort}`);
}
