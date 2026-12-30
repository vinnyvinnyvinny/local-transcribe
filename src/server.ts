import Fastify, { type FastifyError, type FastifyReply, type FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import { Mutex } from 'async-mutex';
import { loadConfig, wholeNumber, type ServiceConfig } from './config.js';
import { RequestError } from './errors.js';
import { languageCode } from './languages.js';
import { KNOWN_MODELS, modelByName, isModelDownloaded, type KnownModel } from './models.js';
import { OpenAiStream, fromOpenAi, openAiModels, toOpenAi, toOpenAiError } from './openai.js';
import { refusalReason } from './access.js';
import { accessOf, checkAccess, noKeyWarning, READS, type Keys } from './access-level.js';
import { downloadUntilReady } from './auto-download.js';
import { SpeechProcess } from './backends/speech-process.js';
import type { ProgressEvent, SettledEvent, TranscriptResult } from './backends/types.js';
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

/** The result settles once the download has finished or failed, and never rejects. */
function startPull(name: string, download: () => Promise<void>): Promise<void> {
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
  return done;
}

const keysOf = (config: ServiceConfig): Keys => ({ apiKey: config.api_key, readApiKey: config.read_api_key, sharedApiKey: config.shared_api_key, sharedReadApiKey: config.shared_read_api_key });

const KEEP_ALIVE_MS = 15_000;

// Global service status — updated during each transcription request.
// Since the mutex serialises all requests, this reflects the request being worked on.
type ServiceStatus = { status: 'idle' } | ProgressEvent;
let serviceStatus: ServiceStatus = { status: 'idle' };
let waitingCount = 0;

function sseEvent(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

interface Job {
  model: KnownModel;
  /** A code, or auto. */
  language: string;
  modelTtl: number;
  words: boolean;
  phrases?: boolean;
  diarize: boolean;
  numSpeakers?: number;
  /** Transcribing with a model that isn't there downloads it, which a read-only key can't do. */
  mayDownload: boolean;
}

function checkDownloaded({ model, mayDownload }: Job, config: ServiceConfig): void {
  if (mayDownload || isModelDownloaded(model, config.cache_dir)) return;
  throw new RequestError(403, 'read_only_key', `Model ${model.name} is not downloaded, and this API key can only read, so it can't download it. Choose another model, or use the main key`);
}

/** Refuses what can't work before any time is spent on it. */
function checkJob(job: Job, config: ServiceConfig): void {
  const { model, language, words, diarize } = job;
  if (language !== 'auto' && model.languages && !model.languages.includes(language)) {
    throw new RequestError(400, 'unsupported_language',
      `${model.name} does not support this language: ${language}. Set model to a Whisper model, such as whisper-medium, or use one of: ${model.languages.join(', ')}.`);
  }
  if ((words || diarize) && model.name === 'whisper-tiny') {
    throw new RequestError(400, 'model_too_small', 'whisper-tiny does not support word-level timestamps. Use whisper-base or larger.');
  }
  // One that is being downloaded already is worth waiting for.
  if (!pulls.has(model.name)) checkDownloaded(job, config);
  if (diarize) {
    const status = getSidecar(config.sidecar_port ?? 9001, config.hf_token).getStatus();
    // Only refuse early for problems that starting the sidecar cannot fix.
    if (status === 'python_missing' || status === 'token_missing') {
      throw new RequestError(503, 'diarization_not_ready', 'Diarisation is not set up. Run: transcribe diarize-setup', { diarization_status: status });
    }
  }
}

/** Nobody is waiting for the answer any more. */
class ClientGoneError extends Error {}

/** Aborts when the caller goes away before the answer is sent, such as after giving up on waiting. */
function whenGone(reply: FastifyReply): AbortSignal {
  const gone = new AbortController();
  const stop = () => gone.abort(new ClientGoneError('The client went away'));
  if (reply.raw.destroyed) stop();
  else reply.raw.once('close', () => { if (!reply.raw.writableFinished) stop(); });
  return gone.signal;
}

/** Waits for its turn, unless the caller goes away first. Returns what ends the turn. */
async function takeTurn(gone: AbortSignal): Promise<() => void> {
  gone.throwIfAborted();
  waitingCount++;
  let leave!: () => void;
  const left = new Promise<null>(resolve => { leave = () => resolve(null); });
  gone.addEventListener('abort', leave, { once: true });
  const turn = mutex.acquire();
  try {
    const release = await Promise.race([turn, left]);
    if (release && !gone.aborted) return release;
    void turn.then(unused => unused());
    throw gone.reason;
  } finally {
    waitingCount--;
    gone.removeEventListener('abort', leave);
  }
}

/** Waits for earlier jobs, then transcribes. Throws a ClientGoneError if the caller goes away. */
async function transcribeInTurn(
  audio: Buffer,
  job: Job,
  config: ServiceConfig,
  gone: AbortSignal,
  { onProgress, onSettled }: { onProgress?: (event: ProgressEvent) => void; onSettled?: (text: string) => void },
): Promise<TranscriptResult> {
  const { model, language, modelTtl, words, phrases, diarize, numSpeakers } = job;
  const release = await takeTurn(gone);

  // A download carries on, or someone whose requests time out would never get the model.
  const stop = new AbortController();
  const stopIfGone = () => { if (gone.aborted && isModelDownloaded(model, config.cache_dir)) stop.abort(gone.reason); };
  gone.addEventListener('abort', stopIfGone);

  let jobDone!: () => void;
  try {
    await pulls.get(model.name);
    stopIfGone();
    stop.signal.throwIfAborted();
    checkDownloaded(job, config);
    activeJob = { model: model.name, done: new Promise(resolve => { jobDone = resolve; }) };

    const sc = diarize ? getSidecar(config.sidecar_port ?? 9001, config.hf_token) : null;
    if (sc) {
      try {
        await sc.ensureReady();
      } catch (err) {
        throw new RequestError(503, 'diarization_not_ready', 'Diarisation could not start. If you have not set it up yet, run: transcribe diarize-setup', {
          detail: err instanceof Error ? err.message : String(err),
          diarization_status: sc.getStatus(),
        });
      }
    }

    const result = await speech.transcribe(audio, {
      model: model.name,
      language,
      cacheDir: config.cache_dir,
      modelTtl,
      wordTimestamps: words || diarize,
      ...(phrases && { phrases }),
      onProgress: (event: ProgressEvent | SettledEvent) => {
        stopIfGone();
        if (event.status === 'settled') return onSettled?.(event.text);
        serviceStatus = event;
        onProgress?.(event);
      },
    }, stop.signal);
    if (!sc || !result.words?.length) return result;

    stop.signal.throwIfAborted();
    // It can't be told to stop one job, so the program is ended. The next job starts it again.
    let stopped: Promise<void> | undefined;
    const stopDiarizing = () => { stopped = sc.stop(); };
    stop.signal.addEventListener('abort', stopDiarizing, { once: true });
    const { segments, speakers_detected } = await sc.diarize(audio, numSpeakers).finally(() => {
      stop.signal.removeEventListener('abort', stopDiarizing);
      return stopped; // Until it's gone, the next one can't use its port.
    });
    return { ...result, segments: alignWordsToDiarisation(result.words, segments, words), speakers_detected };
  } catch (err) {
    // Whatever went wrong then came from stopping it.
    if (stop.signal.aborted) throw gone.reason;
    if (err instanceof RequestError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith(ERR_BAD_AUDIO)) {
      throw new RequestError(400, 'invalid_audio', message.replace(ERR_BAD_AUDIO + ' ', ''));
    }
    console.error('[server] Transcription error:', err);

    // Word timestamp specific errors — surfaced with distinct codes.
    if (message.startsWith(ERR_TINY_MODEL)) throw new RequestError(400, 'model_too_small', message.replace(ERR_TINY_MODEL + ' ', ''));
    if (message.startsWith(ERR_BUG551)) throw new RequestError(500, 'timestamp_error', message.replace(ERR_BUG551 + ' ', ''));
    throw err;
  } finally {
    gone.removeEventListener('abort', stopIfGone);
    serviceStatus = { status: 'idle' };
    activeJob = null;
    jobDone?.();
    release();
  }
}

const isOffline = (message: string) => ['offline', 'ENOTFOUND', 'ECONNREFUSED'].some(sign => message.includes(sign));

/** Starts a stream of events, before any waiting, so that the client knows at once that it is connected. */
function startEvents(reply: FastifyReply): { send: (data: unknown) => void; end: () => void } {
  reply.raw.setHeader('Content-Type', 'text/event-stream');
  reply.raw.setHeader('Cache-Control', 'no-cache');
  reply.raw.setHeader('Connection', 'keep-alive');
  // Comments are ignored by SSE clients, but stop idle timeouts during long silent stretches.
  const keepAlive = setInterval(() => reply.raw.write(': keep-alive\n\n'), KEEP_ALIVE_MS);
  return {
    send: data => { reply.raw.write(sseEvent(data)); },
    end: () => {
      clearInterval(keepAlive);
      reply.raw.end();
    },
  };
}

/** Ends a request that nobody is waiting for. */
function leave(reply: FastifyReply, events: { end: () => void } | null): FastifyReply {
  console.log('[server] Stopped a job, as its caller went away');
  events?.end();
  return reply.hijack();
}

const MAX_UPLOAD_BYTES = 500 * 1024 * 1024; // 500 MB
/** The most audio to keep in memory at once, for the job being done and those that wait. */
const MAX_HELD_BYTES = 1024 * 1024 * 1024; // 1 GB
let heldBytes = 0;

/** Reads a recording into memory. If there is too much there already, it says to come back later. */
async function readAudio(file: AsyncIterable<Buffer>, reply: FastifyReply, maxHeldBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let mine = 0;
  let full = false;
  const letGo = () => {
    heldBytes -= mine;
    mine = 0;
  };
  // Once it's answered, or the caller has gone.
  reply.raw.once('close', letGo);
  for await (const chunk of file) {
    // The rest is still read, as many programs only look at the answer once they have sent everything.
    if (full) continue;
    chunks.push(chunk);
    mine += chunk.length;
    heldBytes += chunk.length;
    // One by itself is always fine.
    if (heldBytes > maxHeldBytes && heldBytes > mine) {
      full = true;
      chunks.length = 0;
      letGo();
    }
  }
  if (full) throw new RequestError(503, 'queue_full', 'Too many recordings are waiting. Try again in a few minutes');
  return Buffer.concat(chunks);
}

export function createServer({ maxUploadBytes = MAX_UPLOAD_BYTES, maxHeldBytes = MAX_HELD_BYTES }: { maxUploadBytes?: number; maxHeldBytes?: number } = {}) {
  const server = Fastify({ logger: false });
  server.register(multipart, { limits: { fileSize: maxUploadBytes } });

  // Some HTTP helpers say that every request is JSON, even one with nothing in it, such as a delete.
  const parseJson = server.getDefaultJsonParser('error', 'error');
  server.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    if (body.length === 0) done(null, undefined);
    else void parseJson(request, body as string, done);
  });

  server.addHook('onRequest', async (request, reply) => {
    const config = await loadConfig();
    const refusal = refusalReason(request.headers.host, request.headers.origin, config.allowed_hosts);
    if (refusal) throw new RequestError(403, 'forbidden', refusal);
    try {
      checkAccess(keysOf(config), request);
    } catch (err) {
      if (err instanceof RequestError && err.status === 401) reply.header('www-authenticate', 'Bearer');
      throw err;
    }
  });

  const isOpenAi = (request: FastifyRequest) => request.url.startsWith('/v1/');

  // For problems the service doesn't raise itself. Earlier versions gave `message` and `statusCode`, so they stay.
  const sendOther = (request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string) =>
    reply.status(status).send(isOpenAi(request) ? toOpenAiError(status, code, message) : { error: message, code, message, statusCode: status });

  server.setErrorHandler((err: FastifyError | RequestError, request, reply) => {
    if (err instanceof RequestError) {
      const { status, code, message, details } = err;
      return reply.status(status).send(isOpenAi(request) ? toOpenAiError(status, code, message) : { error: message, code, ...details });
    }
    if (err.statusCode && err.statusCode < 500) return sendOther(request, reply, err.statusCode, 'invalid_request', err.message);
    console.error('[server]', err);
    return sendOther(request, reply, 500, 'internal_error', err.message);
  });
  server.setNotFoundHandler((request, reply) => sendOther(request, reply, 404, 'not_found', 'There is nothing at this address'));

  const tooLarge = () => new RequestError(413, 'file_too_large',
    `Audio file is too large. The maximum is ${Math.floor(maxUploadBytes / (1024 * 1024))} MB.`);

  server.get('/', async (request, reply) => {
    reply.type('text/html');
    return UI_HTML;
  });

  server.get('/health', async () => {
    const config = await loadConfig();
    // This endpoint is unauthenticated — never return the HuggingFace token or the API keys.
    const { hf_token: _hfToken, api_key: _apiKey, read_api_key: _readApiKey, shared_api_key: _sharedApiKey, shared_read_api_key: _sharedReadApiKey, ...publicConfig } = config;
    const sc = getSidecar(config.sidecar_port ?? 9001, config.hf_token);
    const scStatus = sc.getStatus();
    const defaultModel = modelByName(config.default_model); // the config file may have a wrong name

    return {
      status: 'ok',
      version,
      loaded_model: speech.loadedModel(),
      model_ready: !!defaultModel && isModelDownloaded(defaultModel, config.cache_dir),
      config: publicConfig,
      diarization: {
        available: scStatus === 'ready' || scStatus === 'stopped',
        status: scStatus,
        sidecar_pid: sc.getSidecarPid(),
      },
    };
  });

  server.get('/access', READS, async request => ({ access: accessOf(keysOf(await loadConfig()), request) }));

  server.get('/status', READS, async () => {
    return { ...serviceStatus, queue_depth: waitingCount };
  });

  server.get('/models', READS, async () => {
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
      return reply.status(404).send({ error: `Unknown model: ${requested}`, code: 'unknown_model' });
    }
    const { name } = known;
    if (pulls.has(name)) {
      return reply.status(202).send({ status: 'already_downloading', model: name });
    }
    if (isModelDownloaded(known, config.cache_dir)) {
      return reply.status(200).send({ status: 'already_downloaded', model: name });
    }

    void startPull(name, () => speech.pullModel(known.name, config.cache_dir));
    return reply.status(202).send({ status: 'downloading', model: name });
  });

  server.post('/transcribe', READS, async (request, reply) => {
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
      return reply.status(400).send({ error: `Unknown model: ${requestedModel}. Use GET /models to list available models.`, code: 'unknown_model' });
    }
    const job: Job = { model, language, modelTtl, words: wantsWordTimestamps, diarize: wantsDiarize, numSpeakers, mayDownload: accessOf(keysOf(config), request) === 'read_write' };
    checkJob(job, config);

    const gone = whenGone(reply);
    const audioBuffer = await readAudio(data.file, reply, maxHeldBytes);
    // The multipart parser cuts the stream off at the limit without raising an error here.
    if (data.file.truncated) throw tooLarge();

    if (audioBuffer.length === 0) {
      return reply.status(400).send({ error: 'Empty audio file', code: 'invalid_audio' });
    }

    const events = wantsStream ? startEvents(reply) : null;
    if (mutex.isLocked()) events?.send({ status: 'queued' });

    /** Send the final response, as the last SSE event or as plain JSON. */
    const respond = (code: number, payload: object) => {
      if (!events) return reply.status(code).send(payload);
      events.send({ status: code === 200 ? 'complete' : 'error', ...payload });
      events.end();
      return reply;
    };

    try {
      return respond(200, await transcribeInTurn(audioBuffer, job, config, gone, { onProgress: events?.send }));
    } catch (err) {
      if (err instanceof ClientGoneError) return leave(reply, events);
      if (err instanceof RequestError) return respond(err.status, { error: err.message, code: err.code, ...err.details });
      const message = err instanceof Error ? err.message : String(err);
      if (wantsStream) return respond(500, { error: message, code: 'transcription_failed' });
      if (isOffline(message)) {
        return respond(503, {
          error: 'Model not downloaded and network is unavailable. Download the model first with: transcribe pull ' + model.name,
          code: 'model_not_downloaded',
        });
      }
      return respond(500, { error: 'Transcription failed', code: 'transcription_failed', detail: message });
    }
  });

  // ── For apps written for OpenAI ───────────────────────────────────────────

  /** The recording, and every text field. Fields may come before or after the recording. */
  async function readForm(request: FastifyRequest, reply: FastifyReply): Promise<{ audio: Buffer; fields: Map<string, string[]> }> {
    const missing = () => new RequestError(400, 'no_file', 'No audio file provided. Send it as multipart form data, in a field named file.');
    if (!request.isMultipart()) throw missing();
    const fields = new Map<string, string[]>();
    let audio: Buffer | undefined;
    for await (const part of request.parts()) {
      if (part.type === 'field') {
        fields.set(part.fieldname, [...(fields.get(part.fieldname) ?? []), String(part.value)]);
        continue;
      }
      if (part.fieldname === 'file') audio = await readAudio(part.file, reply, maxHeldBytes);
      else part.file.resume();
      if (part.file.truncated) throw tooLarge();
    }
    if (!audio) throw missing();
    if (!audio.length) throw new RequestError(400, 'invalid_audio', 'Empty audio file');
    return { audio, fields };
  }

  server.post('/v1/audio/transcriptions', READS, async (request, reply) => {
    const gone = whenGone(reply);
    const { audio, fields } = await readForm(request, reply);
    const config = await loadConfig();
    const wanted = fromOpenAi(fields, config.default_model);
    const language = languageCode(wanted.language ?? config.language);
    if (!language) {
      throw new RequestError(400, 'invalid_parameter', `Unknown language: ${wanted.language ?? config.language}. Use a code such as en, or leave it out.`);
    }
    const job: Job = {
      model: modelByName(wanted.model)!,
      language,
      modelTtl: config.model_ttl,
      words: wanted.words,
      phrases: wanted.phrases,
      diarize: wanted.diarize,
      mayDownload: accessOf(keysOf(config), request) === 'read_write',
    };
    checkJob(job, config);

    const events = wanted.stream ? startEvents(reply) : null;
    const stream = events && new OpenAiStream(events.send);
    try {
      const result = await transcribeInTurn(audio, job, config, gone, { onSettled: text => stream?.onText(text) });
      if (!stream) {
        const { type, body } = toOpenAi(result, wanted);
        return reply.type(type).send(body);
      }
      stream.end(result);
    } catch (err) {
      if (err instanceof ClientGoneError) return leave(reply, events);
      const message = err instanceof Error ? err.message : String(err);
      const failure = err instanceof RequestError ? err : isOffline(message)
        ? new RequestError(503, 'model_not_downloaded', `Model ${job.model.name} is not downloaded, and it could not be fetched. Check the network connection.`)
        : new RequestError(500, 'transcription_failed', `Transcription failed: ${message}`);
      if (!events) throw failure;
      events.send(toOpenAiError(failure.status, failure.code, failure.message));
    }
    events?.end();
    return reply;
  });

  server.get('/v1/models', READS, async () => openAiModels());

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
  const warning = noKeyWarning(process.env, keysOf(config), host);
  await server.listen({ port: listenPort, host });
  console.log(`[server] Transcription service listening on http://${host}:${listenPort}`);
  if (warning) console.warn(`[server] ${warning}`);

  const model = modelByName(config.default_model);
  if (config.auto_download && model) {
    void downloadUntilReady(
      () => isModelDownloaded(model, config.cache_dir),
      () => pulls.get(model.name) ?? startPull(model.name, () => speech.pullModel(model.name, config.cache_dir)),
    );
  }
}
