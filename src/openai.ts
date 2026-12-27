// Lets apps written for OpenAI's transcription API use this service, by changing only the address.
import type { DiarisedSegment, Phrase, TranscriptResult } from './backends/types.js';
import { RequestError } from './errors.js';
import { LANGUAGES } from './languages.js';
import { KNOWN_MODELS, modelByName } from './models.js';

const FORMATS = ['json', 'text', 'srt', 'vtt', 'verbose_json', 'diarized_json'] as const;
type Format = (typeof FORMATS)[number];

export interface OpenAiRequest {
  model: string;
  /** As the caller wrote it, if they did. */
  language?: string;
  format: Format;
  stream: boolean;
  /** What the answer needs besides the text. */
  words: boolean;
  phrases: boolean;
  diarize: boolean;
}

/** Reads the text fields of an OpenAI transcription request. Each may be given more than once. */
export function fromOpenAi(fields: Map<string, string[]>, defaultModel: string): OpenAiRequest {
  // Lists arrive as name[] from OpenAI's libraries, and as plain name from some others.
  const all = (name: string) => [...(fields.get(name) ?? []), ...(fields.get(`${name}[]`) ?? [])].filter(Boolean);
  const one = (name: string) => all(name).at(-1);
  const invalid = (message: string) => new RequestError(400, 'invalid_parameter', message);

  // Apps often have OpenAI's model names built in, such as whisper-1 and gpt-4o-transcribe.
  const requested = one('model') ?? defaultModel;
  const name = requested === 'whisper-1' || requested.startsWith('gpt-') ? defaultModel : requested;
  const model = modelByName(name);
  if (!model) {
    throw new RequestError(404, 'unknown_model', `Unknown model: ${name}. Choose from: ${KNOWN_MODELS.map(m => m.name).join(', ')}`);
  }

  const format = (one('response_format') ?? 'json') as Format;
  if (!FORMATS.includes(format)) throw invalid(`Unknown response_format: ${format}. Choose from: ${FORMATS.join(', ')}`);

  const stream = one('stream')?.toLowerCase() === 'true';
  if (stream && !['json', 'text', 'diarized_json'].includes(format)) {
    throw invalid(`${format} cannot be streamed. Leave out stream, or set response_format to json, text or diarized_json.`);
  }

  const granularities = all('timestamp_granularities');
  const unknown = granularities.find(g => g !== 'word' && g !== 'segment');
  if (unknown) throw invalid(`Unknown timestamp_granularities: ${unknown}. Choose from: word, segment`);
  if (granularities.length && format !== 'verbose_json') throw invalid('timestamp_granularities needs response_format to be verbose_json');

  if (all('known_speaker_names').length || all('known_speaker_references').length) {
    throw new RequestError(400, 'unsupported_parameter', 'Speakers cannot be matched to known names. Leave out known_speaker_names and known_speaker_references.');
  }

  // Several languages are only a hint, and the models here can't be given more than one.
  const languages = all('languages');
  return {
    model: model.name,
    language: one('language') ?? (languages.length === 1 ? languages[0] : undefined),
    format,
    stream,
    words: granularities.includes('word'),
    phrases: format === 'srt' || format === 'vtt' || (format === 'verbose_json' && (!granularities.length || granularities.includes('segment'))),
    diarize: format === 'diarized_json',
  };
}

function clock(seconds: number, decimalMark: string): string {
  const ms = Math.round(seconds * 1000);
  const pad = (n: number, length = 2) => String(Math.floor(n)).padStart(length, '0');
  return `${pad(ms / 3_600_000)}:${pad(ms / 60_000 % 60)}:${pad(ms / 1000 % 60)}${decimalMark}${pad(ms % 1000, 3)}`;
}

const cue = ({ start, end, text }: Phrase, mark: string) => `${clock(start, mark)} --> ${clock(end, mark)}\n${text}\n`;

/** OpenAI calls speakers A, B and so on, in the order they first speak. */
function speakerSegments(segments: DiarisedSegment[]) {
  const speakers = [...new Set(segments.map(s => s.speaker))];
  const label = (speaker: string) => {
    const i = speakers.indexOf(speaker);
    return i < 26 ? String.fromCharCode(65 + i) : `Speaker ${i + 1}`;
  };
  return segments.map(({ speaker, start, end, text }, i) =>
    ({ type: 'transcript.text.segment', id: `seg_${i}`, start, end, text, speaker: label(speaker) }));
}

/** The answer to a request that isn't streamed. */
export function toOpenAi(result: TranscriptResult, { format, words, phrases }: OpenAiRequest): { type: string; body: string | object } {
  const heard = result.phrases ?? [];
  const duration = result.duration_ms / 1000;
  const answer = { text: result.transcript, usage: { type: 'duration', seconds: Math.ceil(duration) } };
  switch (format) {
    case 'json':
      return { type: 'application/json', body: answer };
    case 'text':
      return { type: 'text/plain; charset=utf-8', body: `${result.transcript}\n` };
    case 'srt':
      return { type: 'application/x-subrip; charset=utf-8', body: heard.map((p, i) => `${i + 1}\n${cue(p, ',')}\n`).join('') };
    case 'vtt':
      return { type: 'text/vtt; charset=utf-8', body: `WEBVTT\n\n${heard.map(p => `${cue(p, '.')}\n`).join('')}` };
    case 'diarized_json':
      return { type: 'application/json', body: { task: 'transcribe', duration, ...answer, segments: speakerSegments(result.segments ?? []) } };
    case 'verbose_json':
      return {
        type: 'application/json',
        body: {
          task: 'transcribe',
          // OpenAI gives the language's name. Parakeet doesn't say which it heard.
          language: LANGUAGES.find(([code]) => code === result.language)?.[1].toLowerCase() ?? 'unknown',
          duration,
          ...answer,
          ...(words && { words: (result.words ?? []).map(w => ({ ...w, word: w.word.trim() })) }),
          // Libraries expect the last six fields. Nothing here measures them, so they are fixed.
          ...(phrases && {
            segments: heard.map(({ start, end, text }, id) => ({
              id, start, end, text, seek: 0, tokens: [], temperature: 0, avg_logprob: 0, compression_ratio: 1, no_speech_prob: 0,
            })),
          }),
        },
      };
  }
}

/** Turns progress into OpenAI's stream events. Text that has been sent can't be taken back. */
export class OpenAiStream {
  private sent = '';

  constructor(private readonly send: (event: object) => void) {}

  /** @param settled everything heard so far that won't be changed by what follows */
  onText(settled: string): void {
    const text = settled.trim();
    if (text.length <= this.sent.length || !text.startsWith(this.sent)) return;
    this.send({ type: 'transcript.text.delta', delta: text.slice(this.sent.length) });
    this.sent = text;
  }

  end(result: TranscriptResult): void {
    // Now and then the last check of the recording changes earlier text. The final event has it right.
    this.onText(result.transcript);
    for (const segment of speakerSegments(result.segments ?? [])) this.send(segment);
    this.send({ type: 'transcript.text.done', text: result.transcript });
  }
}

/** The shape OpenAI's libraries expect an error to have. */
export function toOpenAiError(status: number, code: string | undefined, message: string): object {
  return { error: { message, type: status < 500 ? 'invalid_request_error' : 'server_error', param: null, code: code ?? null } };
}

export function openAiModels(): object {
  return { object: 'list', data: KNOWN_MODELS.map(m => ({ id: m.name, object: 'model', created: 0, owned_by: 'local-transcribe' })) };
}
