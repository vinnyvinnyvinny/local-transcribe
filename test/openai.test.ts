import { test, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { SpeechProcess } from '../src/backends/speech-process.js';
import type { TranscribeOptions, TranscriptResult } from '../src/backends/types.js';
import { OpenAiStream, fromOpenAi, toOpenAi } from '../src/openai.js';
import { toPhrases } from '../src/phrases.js';
import type { createServer as CreateServer } from '../src/server.js';

const RESULT: TranscriptResult = {
  transcript: 'Hello there. Bye.',
  duration_ms: 3_661_500,
  model_used: 'parakeet-v3',
  language: 'en',
  words: [{ word: ' Hello', start: 0, end: 0.5 }, { word: ' there.', start: 0.5, end: 1 }, { word: ' Bye.', start: 3661, end: 3661.5 }],
  phrases: [{ text: 'Hello there.', start: 0, end: 1 }, { text: 'Bye.', start: 3661, end: 3661.5 }],
};

const home = mkdtempSync(join(tmpdir(), 'transcribe-openai-'));
let server: ReturnType<typeof CreateServer>;
let url: string;
let asked: TranscribeOptions[];
let work: (options: TranscribeOptions) => Promise<TranscriptResult>;

before(async () => {
  process.env['HOME'] = home; // no config file, and it is read from here at import time
  process.env['USERPROFILE'] = home;
  delete process.env['HF_TOKEN'];
  mock.method(SpeechProcess.prototype, 'transcribe', (_audio: Buffer, options: TranscribeOptions) => {
    asked.push(options);
    return work(options);
  });
  const { createServer } = await import('../src/server.js');
  server = createServer({ maxUploadBytes: 1000 });
  await server.listen({ port: 0, host: '127.0.0.1' });
  url = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
});
beforeEach(() => { asked = []; work = async () => RESULT; });
after(async () => { await server.close(); mock.restoreAll(); rmSync(home, { recursive: true, force: true }); });

type Fields = Array<[string, string]>;
function post(fields: Fields = [], { bytes = 10, fileFirst = false } = {}) {
  const form = new FormData();
  const addFile = () => form.append('file', new Blob([new Uint8Array(bytes)]), 'audio.mp3');
  if (fileFirst) addFile();
  for (const [name, value] of fields) form.append(name, value);
  if (!fileFirst) addFile();
  return fetch(`${url}/v1/audio/transcriptions`, { method: 'POST', body: form });
}

test('answers with JSON by default, whichever order the fields arrive in', async () => {
  for (const fileFirst of [true, false]) {
    const res = await post([['model', 'whisper-1'], ['language', 'fr'], ['temperature', '0'], ['prompt', 'Hi']], { fileFirst });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { text: 'Hello there. Bye.', usage: { type: 'duration', seconds: 3662 } });
  }
  assert.equal(asked.length, 2);
  for (const { model, language, wordTimestamps, phrases } of asked) {
    assert.deepEqual({ model, language, wordTimestamps, phrases }, { model: 'parakeet-v3', language: 'fr', wordTimestamps: false, phrases: undefined });
  }
});

test('answers with plain text and subtitles', async () => {
  const text = async (format: string) => (await post([['response_format', format]])).text();
  assert.equal(await text('text'), 'Hello there. Bye.\n');
  assert.equal(await text('srt'),
    '1\n00:00:00,000 --> 00:00:01,000\nHello there.\n\n2\n01:01:01,000 --> 01:01:01,500\nBye.\n\n');
  assert.equal(await text('vtt'),
    'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello there.\n\n01:01:01.000 --> 01:01:01.500\nBye.\n\n');
  assert.deepEqual(asked.map(o => !!o.phrases), [false, true, true]);
});

test('verbose_json gives segments, words or both', async () => {
  const ask = async (...granularities: string[]) =>
    (await post([['response_format', 'verbose_json'], ...granularities.map(g => ['timestamp_granularities[]', g] as [string, string])])).json();

  const plain = await ask();
  assert.equal(plain.language, 'english');
  assert.equal(plain.duration, 3661.5);
  assert.deepEqual(plain.segments.map((s: { id: number; text: string }) => [s.id, s.text]), [[0, 'Hello there.'], [1, 'Bye.']]);
  assert.ok(!('words' in plain));

  const words = await ask('word');
  assert.deepEqual(words.words[0], { word: 'Hello', start: 0, end: 0.5 });
  assert.ok(!('segments' in words));

  const both = await ask('word', 'segment');
  assert.ok(both.words && both.segments);
  assert.deepEqual(asked.map(o => [!!o.wordTimestamps, !!o.phrases]), [[false, true], [true, false], [true, true]]);
});

async function events(res: Response) {
  assert.match(res.headers.get('content-type')!, /^text\/event-stream/);
  return (await res.text()).split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
}

test('streams text once it is settled', async () => {
  work = async ({ onProgress }) => {
    onProgress!({ status: 'loading', model: 'x' });
    onProgress!({ status: 'transcribing', partial: ' Hello their' });
    onProgress!({ status: 'settled', text: ' Hello' });
    onProgress!({ status: 'settled', text: ' Hello there.' });
    return RESULT;
  };
  assert.deepEqual(await events(await post([['stream', 'true']])), [
    { type: 'transcript.text.delta', delta: 'Hello' },
    { type: 'transcript.text.delta', delta: ' there.' },
    { type: 'transcript.text.delta', delta: ' Bye.' },
    { type: 'transcript.text.done', text: 'Hello there. Bye.' },
  ]);
});

test('/transcribe keeps its own format, without the events meant for OpenAI', async () => {
  work = async ({ onProgress }) => {
    onProgress!({ status: 'transcribing', partial: ' Hello' });
    onProgress!({ status: 'settled', text: ' Hello' });
    return { transcript: 'Hello', duration_ms: 1000, model_used: 'parakeet-v3', language: 'auto' };
  };
  const form = new FormData();
  form.append('audio', new Blob([new Uint8Array(10)]), 'a.wav');
  assert.deepEqual(await events(await fetch(`${url}/transcribe?stream=true`, { method: 'POST', body: form })), [
    { status: 'transcribing', partial: ' Hello' },
    { status: 'complete', transcript: 'Hello', duration_ms: 1000, model_used: 'parakeet-v3', language: 'auto' },
  ]);
});

test('text already streamed is never contradicted by a later delta', () => {
  const sent: Array<Record<string, unknown>> = [];
  const stream = new OpenAiStream(event => sent.push(event as Record<string, unknown>));
  stream.onText(' One three');
  stream.end({ ...RESULT, transcript: 'One two three' }); // the last check found a missed word
  assert.deepEqual(sent, [
    { type: 'transcript.text.delta', delta: 'One three' },
    { type: 'transcript.text.done', text: 'One two three' },
  ]);
});

test('speakers are named A, B and so on, in the order they speak', () => {
  const part = (speaker: string, start: number) => ({ speaker, start, end: start + 1, text: `at ${start}` });
  const request = fromOpenAi(new Map([['response_format', ['diarized_json']], ['model', ['gpt-4o-transcribe-diarize']]]), 'parakeet-v3');
  assert.equal(request.diarize, true);
  const { body } = toOpenAi({ ...RESULT, segments: [part('Speaker_2', 0), part('Speaker_1', 1), part('Speaker_2', 2)] }, request);
  const { segments } = body as { segments: Array<{ id: string; speaker: string; type: string }> };
  assert.deepEqual(segments.map(s => s.speaker), ['A', 'B', 'A']);
  assert.deepEqual([segments[1]!.id, segments[1]!.type], ['seg_1', 'transcript.text.segment']);
});

const refusals: Array<[Fields, number, string | null]> = [
  [[['model', 'other']], 404, 'unknown_model'],
  [[['language', 'xx']], 400, 'invalid_parameter'],
  [[['language', 'ja']], 400, 'unsupported_language'],
  [[['languages[]', 'ja']], 400, 'unsupported_language'],
  [[['response_format', 'xml']], 400, 'invalid_parameter'],
  [[['response_format', 'srt'], ['stream', 'true']], 400, 'invalid_parameter'],
  [[['timestamp_granularities[]', 'word']], 400, 'invalid_parameter'],
  [[['response_format', 'verbose_json'], ['timestamp_granularities[]', 'line']], 400, 'invalid_parameter'],
  [[['response_format', 'verbose_json'], ['timestamp_granularities[]', 'word'], ['model', 'whisper-tiny']], 400, 'model_too_small'],
  [[['known_speaker_names[]', 'Anna']], 400, 'unsupported_parameter'],
];
for (const [fields, status, code] of refusals) {
  test(`refuses ${JSON.stringify(fields)} in OpenAI's format`, async () => {
    const res = await post(fields);
    assert.equal(res.status, status);
    const { error } = await res.json();
    assert.equal(error.code, code);
    assert.equal(error.type, 'invalid_request_error');
    assert.equal(typeof error.message, 'string');
    assert.equal(asked.length, 0);
  });
}

test('reports other problems in OpenAI\'s format too', async () => {
  const problem = async (res: Response) => [res.status, (await res.json()).error.code];
  assert.deepEqual(await problem(await post([], { bytes: 5000 })), [413, 'file_too_large']);
  assert.deepEqual(await problem(await post([], { bytes: 0 })), [400, 'invalid_audio']);
  const send = (init: RequestInit) => fetch(`${url}/v1/audio/transcriptions`, { method: 'POST', ...init });
  assert.deepEqual(await problem(await send({})), [400, 'no_file']);
  assert.deepEqual(await problem(await send({ body: new FormData() })), [400, 'no_file']);
  assert.deepEqual(await problem(await send({ headers: { origin: 'https://evil.example' } })), [403, 'forbidden']);

  const logged = mock.method(console, 'error', () => {});
  work = async () => { throw new Error('engine broke'); };
  assert.deepEqual(await problem(await post()), [500, 'transcription_failed']);
  const [event] = await events(await post([['stream', 'true']]));
  assert.equal(event.error.code, 'transcription_failed');
  work = async () => { throw new Error('getaddrinfo ENOTFOUND huggingface.co'); };
  assert.deepEqual(await problem(await post()), [503, 'model_not_downloaded']);
  logged.mock.restore();

  work = async () => RESULT; // the queue still moves after failures
  assert.equal((await post()).status, 200);
});

test('GET /v1/models lists the models in OpenAI\'s format', async () => {
  const { object, data } = await (await fetch(`${url}/v1/models`)).json();
  assert.equal(object, 'list');
  assert.deepEqual(data.at(-1), { id: 'parakeet-v3', object: 'model', created: 0, owned_by: 'local-transcribe' });
});

test('phrases end at sentences, at pauses, and before they grow too long', () => {
  const say = (text: string, step = 0.3) => text.split(' ').map((w, i) => ({ word: ` ${w}`, start: i * step, end: (i + 1) * step }));
  const texts = (words: Parameters<typeof toPhrases>[0]) => toPhrases(words).map(p => p.text);
  assert.deepEqual(texts(say('One two. Three "four?" Five')), ['One two.', 'Three "four?"', 'Five']);
  assert.deepEqual(texts([{ word: ' a', start: 0, end: 1 }, { word: ' b', start: 2.5, end: 3 }]), ['a', 'b']);
  const long = say(Array(60).fill('word').join(' '));
  for (const { text, start, end } of toPhrases(long)) assert.ok(text.length <= 84 && end - start <= 7.001);
  assert.equal(texts(long).join(' '), long.map(w => w.word).join('').trim());
  assert.deepEqual(toPhrases([]), []);
});
