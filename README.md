# local-transcribe

Local speech-to-text service powered by Whisper and Parakeet. HTTP API, browser UI, optional speaker diarisation.

It is part of [local-ai-kit](https://github.com/vinnyvinnyvinny/local-ai-kit), the local building blocks for AI apps. The kit can put it inside your Docker Compose app, or run it alongside speech, search by meaning and links between things.

## Quick start (Docker Compose)

**1. Download the compose file and create your config:**

```bash
curl -O https://raw.githubusercontent.com/vinnyvinnyvinny/local-transcribe/v3.6.0/docker-compose.yml
curl -O https://raw.githubusercontent.com/vinnyvinnyvinny/local-transcribe/v3.6.0/.env.example
cp .env.example .env
```

**2. (Optional) Add your HuggingFace token for speaker diarisation:**

Open `.env` and fill in your token:

```
HF_TOKEN=hf_yourTokenHere
```

Get a free token at https://huggingface.co/settings/tokens, then accept terms for both gated models (one-time browser steps):
- https://huggingface.co/pyannote/speaker-diarization-3.1
- https://huggingface.co/pyannote/segmentation-3.0

You can skip this entirely if you don't need speaker identification.

**3. Start the service:**

```bash
docker compose up -d
```

Open http://localhost:9876 — drag and drop an audio file to transcribe.

**4. (Optional) Download the diarisation model:**

If you added a HuggingFace token in step 2, run this once to download the pyannote model (about 32 MB):

```bash
docker compose exec transcribe node dist/cli.js diarize-setup
```

This usually takes under a minute. After it completes, the Speaker toggle in the browser UI will work.

**Stop the service:**

```bash
docker compose down
```

---

## Quick start (single docker run)

```bash
docker run -d --name transcribe -p 127.0.0.1:9876:9876 -v transcribe-models:/data ghcr.io/vinnyvinnyvinny/local-transcribe:3.6.0
```

Open http://localhost:9876 — drag and drop an audio file to transcribe.

## Transcription API

POST /transcribe with a multipart audio file:

```bash
curl -X POST http://localhost:9876/transcribe -F "audio=@meeting.mp3"
```

Response:
```json
{ "transcript": "Hello, how are you?", "duration_ms": 3200, "model_used": "parakeet-v3", "language": "auto" }
```

## Options

| Parameter | Values | Effect |
|---|---|---|
| ?model=whisper-medium | see [Models](#models) | Which model to use |
| ?timestamps=word | word | Word-level timing (any model except whisper-tiny) |
| ?diarize=true | true | Speaker identification (requires setup) |
| ?num_speakers=2 | integer | Speaker count hint (improves accuracy) |

## Examples

**Basic transcription**
```bash
curl -X POST http://localhost:9876/transcribe \
  -F "audio=@recording.mp3"
```

**Higher accuracy (larger model)**
```bash
curl -X POST "http://localhost:9876/transcribe?model=whisper-large" \
  -F "audio=@recording.mp3"
```

**A language Parakeet doesn't know** (see [Models](#models))
```bash
curl -X POST "http://localhost:9876/transcribe?model=whisper-medium&language=ja" \
  -F "audio=@recording.mp3"
```

**Word-level timestamps**
```bash
curl -X POST "http://localhost:9876/transcribe?timestamps=word" \
  -F "audio=@recording.mp3"
```
```json
{
  "transcript": "Hello world",
  "words": [
    { "word": "Hello", "start": 0.0, "end": 0.42 },
    { "word": "world", "start": 0.44, "end": 0.78 }
  ]
}
```

**Speaker diarisation** _(requires setup — see below)_
```bash
curl -X POST "http://localhost:9876/transcribe?diarize=true" \
  -F "audio=@meeting.mp3"
```
```json
{
  "segments": [
    { "speaker": "Speaker_1", "start": 0.0,  "end": 5.2, "text": "Hello, how are you?" },
    { "speaker": "Speaker_2", "start": 5.5,  "end": 8.1, "text": "Fine, thanks." }
  ],
  "speakers_detected": 2
}
```

**Diarisation with a speaker count hint** _(improves accuracy when you know how many speakers)_
```bash
curl -X POST "http://localhost:9876/transcribe?diarize=true&num_speakers=2" \
  -F "audio=@interview.mp3"
```

**Diarisation + word timestamps**
```bash
curl -X POST "http://localhost:9876/transcribe?diarize=true&timestamps=word" \
  -F "audio=@meeting.mp3"
```
```json
{
  "segments": [
    {
      "speaker": "Speaker_1",
      "start": 0.0,
      "end": 5.2,
      "text": "Hello, how are you?",
      "words": [
        { "word": "Hello,",  "start": 0.0,  "end": 0.42 },
        { "word": "how",     "start": 0.44, "end": 0.60 },
        { "word": "are",     "start": 0.61, "end": 0.72 },
        { "word": "you?",    "start": 0.73, "end": 1.10 }
      ]
    }
  ]
}
```

**Streaming (Server-Sent Events)** — get progress updates in real time
```bash
curl -N -X POST "http://localhost:9876/transcribe?stream=true" \
  -F "audio=@recording.mp3"
```
```
data: {"status":"transcribing","progress":0.45}
data: {"status":"complete","transcript":"Hello world","duration_ms":3200}
```

**Keep the model in memory** — useful when sending many files in quick succession
```bash
# Keep model loaded for 5 minutes between requests
curl -X POST "http://localhost:9876/transcribe?model_ttl=300" \
  -F "audio=@recording.mp3"
```

**Combine options freely**
```bash
curl -X POST "http://localhost:9876/transcribe?model=whisper-large&language=en&diarize=true&num_speakers=3&timestamps=word" \
  -F "audio=@meeting.mp3"
```

---

## Apps written for OpenAI

Apps that use OpenAI's transcription API can use this service instead. In the app's settings, set:

| Setting | Value |
|---|---|
| Base URL | `http://localhost:9876/v1`, or the address in [Network access](#network-access) if the app runs in a container |
| API key | Anything, unless you [set one](#api-key) |
| Model | `whisper-1` for the default model, or any name from [Models](#models) |

```python
from openai import OpenAI

client = OpenAI(base_url="http://localhost:9876/v1", api_key="unused")
with open("meeting.mp3", "rb") as audio:
    print(client.audio.transcriptions.create(model="whisper-1", file=audio).text)
```

Or, for subtitles:

```bash
curl http://localhost:9876/v1/audio/transcriptions \
  -F file=@meeting.mp3 -F response_format=srt -o meeting.srt
```

`POST /v1/audio/transcriptions` takes these form fields:

| Field | Notes |
|---|---|
| `file` | The recording, up to 500 MB |
| `model` | A name from [Models](#models). `whisper-1`, and names starting with `gpt-`, mean the default model |
| `language` | A code such as `en`. The default model, Parakeet, refuses languages it doesn't know |
| `response_format` | `json` (default), `text`, `srt`, `vtt`, `verbose_json`, or `diarized_json` to label speakers, which [needs setup](#speaker-diarisation-setup-one-time) |
| `timestamp_granularities[]` | `segment` (default), `word` or both. Only for `verbose_json` |
| `stream` | `true` sends text as it is heard, in pieces of up to a minute of speech. Not for `srt`, `vtt` or `verbose_json` |
| `known_speaker_names[]`, `known_speaker_references[]` | Refused |
| Anything else, such as `prompt` and `temperature` | Ignored |

- In `verbose_json`, `language` is `unknown` if Parakeet was used and you didn't name one. Each segment's `seek`, `tokens`, `temperature`, `avg_logprob`, `compression_ratio` and `no_speech_prob` are fixed values, there only because some apps expect them. Don't use them to judge quality.
- When streaming, use the text in the final `transcript.text.done` event. It occasionally corrects what was sent before.
- OpenAI's libraries give up after 10 minutes by default. Raise their `timeout` for long recordings.
- Under `/v1`, errors have OpenAI's shape, with the message in `error.message`.
- `GET /v1/models` lists the models in OpenAI's format. Translation (`/v1/audio/translations`) isn't available.

---

## Errors

Errors are JSON with a message for people in `error`, and a fixed name for programs in `code`. With `?stream=true`, errors found once work has started arrive as an event with `"status": "error"`.

| Status | `code` | Meaning |
|---|---|---|
| 400 | `no_file`, `invalid_audio`, `invalid_parameter`, `model_too_small`, `unsupported_language`, `unknown_model`, `invalid_request` | Something is wrong with the request |
| 401 | `invalid_api_key` | An [API key](#api-key) is set, and the request didn't send it |
| 403 | `read_only_key` | The request would change something, and was sent with the `READ_API_KEY`. See [Read-only key](#read-only-key) |
| 403 | `forbidden` | The request came from another website or an unknown host name — see [Network access](#network-access) |
| 404 | `unknown_model`, `not_found` | No such model or address |
| 413 | `file_too_large` | The file is over 500 MB |
| 500 | `transcription_failed`, `internal_error` | Transcription failed; `detail` says why |
| 503 | `queue_full` | More than 1 GB of recordings are waiting. Try again in a few minutes |
| 503 | `diarization_not_ready`, `model_not_downloaded` | Diarisation is not set up, or the model could not be downloaded |

---

## Speaker diarisation setup (one-time)

Diarisation identifies who said what. It requires a free HuggingFace account.

1. **Accept model terms** — the pipeline uses two gated models; both require a one-time click in the browser:
   - https://huggingface.co/pyannote/speaker-diarization-3.1
   - https://huggingface.co/pyannote/segmentation-3.0
2. **Get a token** at https://huggingface.co/settings/tokens
3. **Run setup** (about 32 MB, usually under a minute):

For Docker Compose:
```bash
docker compose exec transcribe node dist/cli.js diarize-setup
```

For `docker run` (single container):
```bash
docker exec -it transcribe node dist/cli.js diarize-setup   # asks for your token
```

4. **Use it:**

```bash
curl -X POST "http://localhost:9876/transcribe?diarize=true" -F "audio=@meeting.mp3"
```

Response:
```json
{
  "segments": [
    { "speaker": "Speaker_1", "start": 0.0, "end": 5.2, "text": "Hello, how are you?" },
    { "speaker": "Speaker_2", "start": 5.5, "end": 8.1, "text": "Fine, thanks." }
  ],
  "speakers_detected": 2,
  "duration_ms": 8100,
  "model_used": "whisper-base",
  "language": "en"
}
```

Combine with `?timestamps=word` to get per-word timing inside each speaker turn.

## Configuration

Set via environment variables — add them to your `.env` file (Docker Compose) or pass with `docker run -e`:

| Variable | Default | Description |
|---|---|---|
| `WHISPER_MODEL` | `parakeet-v3` | Default model — any name from [Models](#models) |
| `WHISPER_LANGUAGE` | `auto` | Transcription language (ISO 639-1 code e.g. `en`, `fr`) or `auto` to detect |
| `AUTO_DOWNLOAD` | `false` | `true` downloads the default model at startup, if it isn't there yet. Otherwise it is downloaded on first use, and that request waits for it |
| `MODEL_TTL` | `0` | Seconds to keep model in memory after a request. `0` = unload immediately, `-1` = never unload |
| `MEMORY_LIMIT` | `6g` | Most memory the container may use (Docker Compose) — see [Memory](#memory) |
| `HF_TOKEN` | — | HuggingFace token — required for speaker diarisation |
| `PORT` | `9876` | Port to reach the service on (the host port with Docker Compose; the container always uses `9876`) |
| `BIND_ADDRESS` | `127.0.0.1` | Address Docker Compose publishes on. Another one needs an [API key](#api-key) — see [Network access](#network-access) |
| `HOST` | `127.0.0.1` | Address to listen on without Docker |
| `ALLOWED_HOSTS` | — | Extra host names to accept, comma-separated |
| `API_KEY` | — | A key that every request must send, or `open` for none. See [API key](#api-key) |
| `READ_API_KEY` | — | A second key that can't change anything. See [Read-only key](#read-only-key) |
| `WHISPER_CACHE_DIR` | `~/.transcribe/models` | Where speech models are stored without Docker. With Docker they are in the `transcribe-models` volume |

All settings except `API_KEY` and `READ_API_KEY` can also be set in `~/.transcribe/config.json` (npm installs) — environment variables take precedence. An invalid environment variable stops the service from starting, with a message saying which one.

## Privacy

Audio and transcripts stay on your machine. ONNX Runtime, which runs the speech models, can send usage data to Microsoft; the service turns that off.

## Memory

Peak use depends mainly on the model, not on the length of the recording:

| Model | Peak |
|---|---|
| whisper-base | 1 GB |
| whisper-medium | 3.5 GB |
| whisper-large | 11 GB |
| parakeet-v3 (default) | 2.5 GB |

Speaker diarisation adds about 2 GB, after transcription has finished unless `MODEL_TTL` keeps the model loaded. Each upload is also held in memory until its turn comes.

Docker Compose limits the container to 6 GB. Set `MEMORY_LIMIT=14g` for `whisper-large`. If a job reaches the limit, that job fails with an "out of memory" error and the service carries on. With Docker Desktop, the limit must also fit within the memory given to Docker in its settings.

## Network access

By default only this machine can connect, no key is needed, and web pages on other sites are refused.

### API key

To let in only apps that know a key, make one:

```bash
openssl rand -hex 32
```

Put it in `.env` as `API_KEY=...` and run `docker compose up -d`. Then send it with every request:

```bash
curl http://localhost:9876/models -H "Authorization: Bearer YOUR_KEY"
```

Apps written for OpenAI send it this way already: put it in their API key setting. The browser page asks for it, and forgets it when you close the tab. To check that it is on, the same command without the header should answer `401`.

- `GET /health` and the page itself stay open, so that Docker and apps can see the service is running. Neither shows your data or the key.
- Whoever has this key can do anything the service can. For apps that only need to use it, there is a [read-only key](#read-only-key).
- **If other devices can connect, it needs a key.** With `BIND_ADDRESS=0.0.0.0` and no key at all, the service doesn't start. If you want to let anyone who can connect do everything, set `API_KEY=open`.
- **The key isn't encrypted on its way,** and nor is anything else. Beyond this computer, use a network you trust, or put a proxy with HTTPS in front.

The `transcribe` command reads the same setting. Neither key can be set in `config.json`.

### Read-only key

An app or person that only uses the service can have a key that can't change it. Make another key, and put it in `.env` as `READ_API_KEY=...`, beside `API_KEY`. Then give them this key instead.

- It can transcribe, and see which models there are. It can't download a model, or unload the one in memory: those answer `403`, with the code `read_only_key`. The browser page works with it, and hides what it can't do.
- Transcribing with a model that isn't there normally downloads it. With this key, it's refused instead.
- If you set up diarisation, its own model can still be downloaded the first time it's used.
- It must be different from `API_KEY`, or the service refuses to start.
- **With only this key, and no `API_KEY`, the service is read-only for everyone.** Every request then needs it, and nobody can make changes until you set `API_KEY`.

### From another container

| Docker setup | What to do | URL |
|---|---|---|
| Docker Desktop | Nothing | `http://host.docker.internal:9876` |
| Docker Engine on Linux | Uncomment `COMPOSE_FILE` in `.env` | `http://host.docker.internal:9876` |
| Any | Attach the calling container to the `local-transcribe` network | `http://local-transcribe:9876` |

On Docker Engine, download `docker-compose.linux.yml` next to `docker-compose.yml`. The calling container also needs `--add-host host.docker.internal:host-gateway` (`extra_hosts` in Compose). If your bridge address isn't `172.17.0.1`, set `DOCKER_BRIDGE_IP` to the result of:

```bash
docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}'
```

A host firewall such as `ufw` may also need to allow containers to reach the port. The `local-transcribe` network avoids all of this.

### From another device

Set `BIND_ADDRESS=0.0.0.0` and [an API key](#api-key), and leave `COMPOSE_FILE` commented out, as that address already covers the bridge. Browsers only allow recording from the microphone over HTTPS or on `localhost`; choosing a file works everywhere. Without a key, the service doesn't start, unless you set `API_KEY=open`. Anyone on your network can then use it. To connect by name rather than IP address, add the name to `ALLOWED_HOSTS`.

## Updating

The compose file names an exact version, so nothing changes until you choose to update. Read the [changelog](CHANGELOG.md), change the version in `docker-compose.yml` (or download that version's file), then:

```bash
docker compose up -d
```

To go back, restore the previous version number and run the same command.

### From 2.x

Inside Docker, the service now listens on port 9876 instead of 8080:

- **With Docker Compose:** download the new `docker-compose.yml`, rather than only changing the version in yours. The address on your computer stays the same.
- **With `docker run`:** use `-p 127.0.0.1:9876:9876`, or `-p 127.0.0.1:8080:9876` to keep the old address.
- **From another container:** change `http://local-transcribe:8080` to `http://local-transcribe:9876`.

To keep the old port inside Docker, set `PORT=8080` in the container's environment.

### From 2.0

- The default model is now `parakeet-v3`, which is downloaded on first use (630 MB). It knows only 25 European languages and reports `language` as `auto`; see [Models](#models). To keep the old default, set `WHISPER_MODEL=whisper-medium`. If `WHISPER_LANGUAGE` is a language Parakeet doesn't know, you need to, or requests that don't choose a model are refused.
- `whisper-tiny`, `base`, `small` and `medium` use new model files, which are downloaded on first use (`medium`: 940 MB). `whisper-large` keeps its files.
- The old files are no longer used. To remove them and free the space:

  ```bash
  docker compose exec transcribe sh -c 'rm -rf /data/whisper-models/Xenova/whisper-tiny /data/whisper-models/Xenova/whisper-base /data/whisper-models/Xenova/whisper-small /data/whisper-models/Xenova/whisper-medium'
  ```

  Without Docker, they are in `~/.transcribe/models/Xenova`. Keep them if you might go back to 2.0.

### From 1.x

Coming from 1.x, the notes for 2.0 above apply too.


1. The service now runs without root access, so give it ownership of your existing models. Do this once, after downloading the new `docker-compose.yml` and before starting it:

   ```bash
   docker compose run --rm --no-deps --user root --entrypoint chown transcribe -R node:node /data
   ```

   Without this, models you already have still work, but new downloads fail. Run it from the same folder as before: the project must be called `local-transcribe` to find your existing models, which is the case if your folder has that name. If it doesn't, change `name:` in the compose file to your folder's name.
2. Only this machine can connect by default. See [Network access](#network-access) to change that.
3. `WHISPER_MODEL` and `MODEL_TTL` in `.env` were ignored by the old compose file and now take effect. `LANGUAGE` is now `WHISPER_LANGUAGE`.
4. If you use speaker diarisation, run `diarize-setup` again. Its models are now kept in the volume, so they survive updates.

## Uninstall

With Docker Compose (`-v` also removes downloaded models):

```bash
docker compose down -v
```

With `docker run`:

```bash
docker rm -f transcribe
docker volume rm transcribe-models  # also removes downloaded models
```

## What a key allows

`GET /access` answers `{ "access": "read_only" }` if it was sent the `READ_API_KEY`, and `read_write` if the request can also make changes, including when the service has no key.

## Health check

```bash
curl http://localhost:9876/health
```

The response includes diarisation status, and `model_ready`, which says whether the default model is downloaded:
```json
{
  "status": "ok",
  "version": "3.6.0",
  "model_ready": true,
  "diarization": {
    "available": true,
    "status": "ready",
    "sidecar_pid": 42
  }
}
```

Diarisation starts with the first request that needs it. Until then, `status` is `stopped` if it is set up, or `not_setup` if it isn't. `available` is `true` for both `ready` and `stopped`.

## npm / non-Docker usage

Install globally:

```bash
npm install -g @vinnyvinnyvinny/local-transcribe
transcribe start
```

Or without installing:

```bash
npx @vinnyvinnyvinny/local-transcribe start
```

The service listens on http://localhost:9876 by default. Transcribe a file from the command line:

```bash
transcribe file recording.mp3
transcribe file recording.mp3 --timestamps --format json
```

Set up diarisation on npm install:

```bash
transcribe diarize-setup   # asks for your token
```

### CLI reference

```bash
transcribe start               # Start the service (default port 9876)
transcribe start --port 8080   # Start on a custom port
transcribe stop                # Stop the service
transcribe pull parakeet-v3    # Pre-download a model
transcribe models              # List models and download status
transcribe unload              # Unload model from memory
transcribe config              # Print current config
transcribe file <audio>        # Transcribe a file (service must be running)
transcribe diarize-setup       # Set up speaker diarisation
```

## Models

| Model | Download | Speed | Accuracy | Languages |
|---|---|---|---|---|
| whisper-tiny | 40 MB | Fastest | Basic | 99 |
| whisper-base | 75 MB | Fast | Good | 99 |
| whisper-small | 240 MB | Medium | Better | 99 |
| whisper-medium | 940 MB | Slow | Great | 99 |
| whisper-large | 1.5 GB | Slowest | Best | 99 |
| parakeet-v3 (default) | 630 MB | Fast | Great | 25 European |

**Parakeet** is about as accurate as `whisper-medium` and several times faster. For other languages, use a Whisper model with `?model=`, or make one the default with `WHISPER_MODEL=whisper-medium`. Before relying on Parakeet:

- It knows Bulgarian, Croatian, Czech, Danish, Dutch, English, Estonian, Finnish, French, German, Greek, Hungarian, Italian, Latvian, Lithuanian, Maltese, Polish, Portuguese, Romanian, Russian, Slovak, Slovenian, Spanish, Swedish and Ukrainian. **Speech in any other language comes out as nonsense**, without an error, unless you name the language with `?language=`.
- It works out the language itself but doesn't say which it was, so `language` in the response is `auto` unless you set it. Setting it doesn't change the transcript.

Parakeet TDT 0.6B v3 is by NVIDIA, [converted by istupakov](https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx) and licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). It is downloaded from Hugging Face when first used.

Pre-download a model before first use: `transcribe pull parakeet-v3`

## Long audio

Recordings can be any length, up to the 500 MB upload limit. They are heard in windows of 30 seconds (Whisper) or 60 seconds (Parakeet), so memory use barely changes with length; see [Memory](#memory). Both engines check for speech that was passed over and hear it again.

## Audio quality guidance

- Minimum 16kHz sample rate; mono preferred (stereo accepted)
- Clean close-mic audio: DER ~11–17%
- Telephony / compressed: DER ~27%
- Ambient / crosstalk: DER ~22–47%+
- At least 5–10 seconds of speech per speaker for reliable identification

## Development

Its errors, field names and settings follow [the rules that all of local-ai-kit's tools share](https://github.com/vinnyvinnyvinny/local-ai-kit/blob/main/CONVENTIONS.md).

## Licence

MIT
