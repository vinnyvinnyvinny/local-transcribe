# Contributing

## Running locally

```bash
git clone https://github.com/vinnyvinnyvinny/local-transcribe.git
cd local-transcribe
npm install
npm run build
node dist/index.js
```

Or in development mode (no build step, uses `tsx`):

```bash
npm run dev
```

## Running with Docker

First, in `.env`:

```
COMPOSE_FILE=docker-compose.yml:docker-compose.dev.yml
```

`docker compose up --build` then builds this folder and serves it on http://localhost:9880, with its own models, beside any installed copy. Without that line, compose commands here act on the installed copy.

To check an image, `scripts/smoke-test.sh local-transcribe:dev` starts a separate container and transcribes a short recording.

## Running the linter / type check

```bash
npm run lint
```

## Tests

```bash
npm test
```

The tests need no models, Python or network. `test-cli.sh` is a longer, interactive check of an installed copy with real models: `npm run build && npm link`, then `bash test-cli.sh`.

## Project structure

```
src/
  index.ts             — entry point in Docker (starts the server)
  cli.ts               — the transcribe command
  server.ts            — HTTP routes, the job queue and model downloads
  access.ts            — which hosts and websites may use the service
  config.ts            — settings from the environment and ~/.transcribe/config.json
  models.ts            — known models and whether they are downloaded
  languages.ts         — languages Whisper knows
  diarize.ts           — matches timed words to speakers
  ui.ts                — the web page
  backends/
    types.ts           — the TranscriptionBackend interface
    whisper.ts         — loads and runs Whisper
    whisper-process.ts — runs it in a child process and unloads it when idle
    whisper-worker.ts  — that child process
  sidecar/
    process.ts         — starts and stops a Python process
    manager.ts         — the Pyannote process for speaker diarisation
    server.py          — its Python side
```

Whisper runs in its own process because it blocks the thread it runs on, and because ending the process is what frees the model's memory.

`parakeet.patch` holds an unfinished NVIDIA Parakeet backend that was removed before release. Its first lines say how to restore it and what is still wrong with it.

## Releasing

1. Set the new version in `package.json`, `package-lock.json`, `docker-compose.yml` and `README.md`, and date its entry in `CHANGELOG.md`. `scripts/check-version.sh 2.0.0` lists anything missed.
2. Commit, then push a matching tag such as `v2.0.0`. GitHub runs the checks, builds and tests an image for each platform, and publishes them only if everything passes.
3. When that has finished, publish the same commit to npm with `npm publish`.

Pushing to `main` runs the checks but publishes nothing.

## Reporting bugs

Open an issue at https://github.com/vinnyvinnyvinny/local-transcribe/issues
