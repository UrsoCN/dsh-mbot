#!/usr/bin/env bash
# Mandatory maintained Host entry point. exec preserves native Host PID/signals.
set -Eeuo pipefail
security_prefix=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
exec node --import "$security_prefix/fetch-preload.mjs" "$security_prefix/node_modules/.bin/dsh" "$@"
