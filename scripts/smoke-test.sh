#!/usr/bin/env bash
# Starts an image, downloads a small real model and transcribes a short recording.
# Usage: scripts/smoke-test.sh IMAGE
set -euo pipefail
cd "$(dirname "$0")/.."

name="local-transcribe-smoke-$$"
trap 'docker logs "$name" || true; docker rm -f -v "$name" >/dev/null' EXIT
docker run -d --name "$name" --memory 4g -p 127.0.0.1::8080 "$1" >/dev/null
url="http://$(docker port "$name" 8080/tcp)"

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

for model in whisper-base parakeet-v3; do
  result=$(curl -fsS --max-time 600 "$url/transcribe?model=$model&timestamps=word" -F audio=@test/fixtures/speech.mp3)
  echo "$result"
  jq -e '(.transcript | ascii_downcase | contains("quick brown fox")) and (.words | length) > 10' <<<"$result" >/dev/null
done
echo "Smoke test passed: $1"
