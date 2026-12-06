#!/usr/bin/env bash
set -Eeuo pipefail
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
common=$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)
lock=${MBOT_VALIDATION_LOCK:-${common%/.git}/.issueq/validation.lock}
mkdir -p -- "$(dirname -- "$lock")"
exec flock "$lock" node "$repo/tests/recovery-combined.mjs"
