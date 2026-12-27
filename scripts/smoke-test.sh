#!/usr/bin/env bash
# Starts an image, which downloads its default model by itself, and transcribes a short recording.
# Usage: scripts/smoke-test.sh IMAGE
set -euo pipefail
cd "$(dirname "$0")/.."

name="local-transcribe-smoke-$$"
trap 'docker logs "$name" || true; docker rm -f -v "$name" >/dev/null' EXIT
docker run -d --name "$name" --memory 4g -e AUTO_DOWNLOAD=true -p 127.0.0.1::9876 "$1" >/dev/null
url="http://$(docker port "$name" 9876/tcp)"

for _ in $(seq 60); do
  curl -fs "$url/health" >/dev/null && break
  sleep 1
done

version=$(jq -r .version package.json)
curl -fsS "$url/health" | jq -e --arg v "$version" '.status == "ok" and .version == $v' >/dev/null
test "$(docker exec "$name" id -u)" != 0

# Speaker labelling needs a HuggingFace token to run, but its packages must at least load together.
docker exec "$name" python3 -W ignore -c 'import fastapi, uvicorn; from pyannote.audio import Pipeline'
docker exec "$name" test -f dist/sidecar/server.py

# The model must arrive by itself, without being asked for.
for _ in $(seq 600); do
  curl -fsS "$url/health" | jq -e .model_ready >/dev/null && break
  sleep 1
done
curl -fsS "$url/health" | jq -e .model_ready >/dev/null

for model in whisper-base parakeet-v3; do
  result=$(curl -fsS --max-time 600 "$url/transcribe?model=$model&timestamps=word" -F audio=@test/fixtures/speech.mp3)
  echo "$result"
  jq -e '(.transcript | ascii_downcase | contains("quick brown fox")) and (.words | length) > 10' <<<"$result" >/dev/null
done

# OpenAI's API, with the default model unless another is named.
openai() { curl -sS --max-time 600 "$url/v1/audio/transcriptions" -F file=@test/fixtures/speech.mp3 "$@"; }
openai -F model=whisper-1 | jq -e '.text | ascii_downcase | contains("quick brown fox")' >/dev/null
for model in whisper-base parakeet-v3; do
  subtitles=$(openai -F model="$model" -F response_format=srt)
  echo "$subtitles"
  grep -E '^00:00:0[0-9],[0-9]{3} --> 00:00:0[0-9],[0-9]{3}$' <<<"$subtitles" >/dev/null
  tr '\n' ' ' <<<"$subtitles" | grep -i 'lazy dog' >/dev/null
done
openai -F response_format=verbose_json -F 'timestamp_granularities[]=word' | jq -e '(.words | length) > 10' >/dev/null
openai -F stream=true | grep '"transcript.text.done"' | grep -i 'lazy dog' >/dev/null
openai -F model=other | jq -e '.error.code == "unknown_model"' >/dev/null
curl -fsS "$url/v1/models" | jq -e '[.data[].id] | index("parakeet-v3")' >/dev/null
echo "Smoke test passed: $1"
