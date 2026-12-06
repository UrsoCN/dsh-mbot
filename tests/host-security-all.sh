#!/usr/bin/env bash
# Caller holds .issueq/validation.lock for this whole sequence (no nested flock).
set -Eeuo pipefail
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
cd "$repo"
if [[ $# != 1 || $1 != /tmp/* ]]; then
  printf 'Usage: flock <validation.lock> bash tests/host-security-all.sh /tmp/<fresh-output>\n' >&2
  exit 2
fi
output=$1
prefix=$output/maintained
node ops/host-security/prepare.mjs --output "$output"
node tests/host-security-http.mjs --prefix "$prefix"
node tests/sdk-compat.mjs --dsh "$prefix/bin/dsh" --security-layer "$prefix" --output "$output/sdk-node24.9"
node tests/host-security-validation.mjs --prefix "$prefix" regression
node tests/host-security-validation.mjs --prefix "$prefix" install
if [[ -n ${MBOT_SECURITY_NODE24:-} ]]; then
  "$MBOT_SECURITY_NODE24" tests/host-security-http.mjs --prefix "$prefix"
  "$MBOT_SECURITY_NODE24" tests/sdk-compat.mjs --dsh "$prefix/bin/dsh" --security-layer "$prefix" --output "$output/sdk-node24.22"
fi
node ops/host-security/verify.mjs --prefix "$prefix"
