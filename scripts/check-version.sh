#!/usr/bin/env bash
# Checks that every file naming a version agrees, and that the changelog entry has a date.
# Usage: scripts/check-version.sh VERSION
cd "$(dirname "$0")/.."
version=${1:?Usage: scripts/check-version.sh VERSION}
failed=0

check() {
  local what=$1
  shift
  "$@" >/dev/null || { echo "Not ready for $version: $what"; failed=1; }
}

image="ghcr.io/vinnyvinnyvinny/local-transcribe"
check "package.json" jq -e --arg v "$version" '.version == $v' package.json
check "package-lock.json" jq -e --arg v "$version" '.version == $v and .packages[""].version == $v' package-lock.json
check "docker-compose.yml image" grep -F "image: $image:$version" docker-compose.yml
check "README download links" grep -F "/v$version/docker-compose.yml" README.md
check "README docker run command" grep -F "$image:$version" README.md
check "dated CHANGELOG entry" grep -E "^## \[${version//./\\.}\] — [0-9]{4}-[0-9]{2}-[0-9]{2}$" CHANGELOG.md
exit "$failed"
