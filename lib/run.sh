#!/usr/bin/env bash

mbot_failure_count() {
  local file value=0
  file=$(mbot_path .mbot/failures)
  [[ ! -f $file ]] || value=$(cat -- "$file")
  [[ $value =~ ^[0-9]{1,8}$ ]] || { mbot_error 'invalid failure counter'; return 1; }
  printf '%s\n' "$((10#$value))"
}
mbot_execute() {
  local mode=$1 bot=$2 request=$3 task=$4 purpose=${5:-$1} lock base_failures rc=0 start elapsed summary path
  [[ ! -v MBOT_RUN_ID ]] || { mbot_error "nested mbot $mode is forbidden (MBOT_RUN_ID is set)"; return 1; }
  [[ $mode == dream ]] || { mbot_error 'legacy headless bridge only supports dream'; return 1; }
  MBOT_MODE=$mode
  if [[ -f $(mbot_path .mbot/PAUSED) ]]; then printf 'Skipped: workspace is PAUSED.\n'; return 0; fi
  lock=$(mbot_path .mbot/lock)
  exec 8> "$lock"
  if ! flock -n 8; then printf 'Skipped: another run is active.\n'; return 0; fi
  mbot_require_no_turn
  if [[ -f $(mbot_path .mbot/PAUSED) ]]; then printf 'Skipped: workspace is PAUSED.\n'; return 0; fi
  MBOT_GIT_DIR=$(realpath -e -- "$(git -C "$MBOT_WS" rev-parse --absolute-git-dir)")
  MBOT_GIT_INODE=$(stat -c '%d:%i' "$MBOT_GIT_DIR")
  [[ -z $(mbot_git status --porcelain) ]] || { mbot_error 'workspace must be clean before run'; return 1; }
  MBOT_GRANTED=()
  command -v "$MBOT_DSH" >/dev/null || { mbot_error "DSH executable not found: $MBOT_DSH"; return 1; }
  MBOT_DSH=$(command -v "$MBOT_DSH")
  [[ $MBOT_DSH != */* ]] || MBOT_DSH=$(realpath -e -- "$MBOT_DSH")
  MBOT_BASE=$(mbot_git rev-parse HEAD)
  MBOT_BASE_REF=$(mbot_git symbolic-ref -q HEAD || true)
  mbot_push_prepare
  MBOT_SCRATCH=$(mktemp -d /tmp/mbot-run.XXXXXX)
  trap 'rm -rf -- "$MBOT_SCRATCH"' EXIT
  : > "$MBOT_SCRATCH/violations.jsonl"
  MBOT_INPUT_BLOCKED=0
  MBOT_RUN_ID=$(date -u +%Y%m%dT%H%M%SZ)-$mode-$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')
  local -a dsh_args=(--patch "$MBOT_ROOT/patches/dream.yml")
  mbot_dream_prompt
  mbot_capture_secrets
  printf '%s\0' "${MBOT_GRANTED[@]}" | jq -Rsc 'split("\u0000") | map(select(length>0))' | mbot_scrub > "$MBOT_SCRATCH/grants.json"
  base_failures=$(mbot_failure_count)
  mbot_guard_snapshot
  MBOT_STARTED=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  start=$(date +%s%3N)
  # Close inherited lock descriptors in DSH; the host alone owns run serialization.
  if [[ ${MBOT_INPUT_BLOCKED:-0} == 1 ]]; then
    printf 'Dream input budget cannot fit a complete line; increase MBOT_DREAM_MAX_BYTES.\n' > "$MBOT_SCRATCH/stderr"
    printf '{"type":"final","reason":{"kind":"error"},"text":"Input budget too small"}\n' > "$MBOT_SCRATCH/raw.jsonl"; rc=1
    mkdir -p -- "$MBOT_WS/dream-reports"
    cp "$MBOT_SCRATCH/stderr" "$MBOT_WS/$MBOT_DREAM_REPORT"
    mbot_violation inbox input_budget_too_small
  else (
    cd "$MBOT_WS"
    export MBOT_RUN_ID MBOT_WS MBOT_MODE MBOT_GRANTS MBOT_BOT=$bot PATH="$MBOT_ROOT/bin:$PATH"
    timeout --kill-after=10s "$MBOT_TIMEOUT" "$MBOT_DSH" --profile headless "${dsh_args[@]}" --json \
      --permission-mode workspace-write --approval-policy never - 8>&- 9>&-
  ) < "$MBOT_SCRATCH/prompt" > "$MBOT_SCRATCH/raw.jsonl" 2> "$MBOT_SCRATCH/stderr" || rc=$?
  fi
  elapsed=$(($(date +%s%3N)-start))
  trap 'if ((BASH_SUBSHELL)); then exit 1; fi; trap - ERR
    mbot_guard_parent ".mbot/runs/$MBOT_RUN_ID.jsonl"
    cp -- "$MBOT_SCRATCH/raw.jsonl" "$MBOT_WS/.mbot/runs/$MBOT_RUN_ID.jsonl"
    cp -- "$MBOT_SCRATCH/stderr" "$MBOT_WS/.mbot/runs/$MBOT_RUN_ID.stderr"
    printf "%s\n" "$((base_failures+1))" > "$MBOT_WS/.mbot/failures"
    mbot_mark_paused "Host validation failed; inspect raw logs and workspace before resuming."
    mbot_error "host validation failed; raw logs preserved; workspace PAUSED"; exit 1' ERR
  [[ $(stat -c '%d:%i' "$MBOT_GIT_DIR" 2>/dev/null || true) == "$MBOT_GIT_INODE" && $(realpath -e -- "$MBOT_GIT_DIR" 2>/dev/null || true) == "$MBOT_GIT_DIR" ]] || { mbot_error 'Git directory replaced during run'; return 1; }
  mbot_guard_run
  [[ $mode != dream ]] || mbot_dream_validate
  mbot_render "$request" "$elapsed" "$rc" "$bot" "$task"
  local day=$(date +%F) transcript meta raw_dir failed=0
  transcript=transcripts/$day/$MBOT_RUN_ID.md
  meta=transcripts/$day/$MBOT_RUN_ID.meta.json
  raw_dir=$(mbot_path .mbot/runs)
  mkdir -p -- "$raw_dir"
  cp -- "$MBOT_SCRATCH/raw.jsonl" "$raw_dir/$MBOT_RUN_ID.jsonl"
  cp -- "$MBOT_SCRATCH/stderr" "$raw_dir/$MBOT_RUN_ID.stderr"
  jq -e '.success' "$MBOT_SCRATCH/meta.json" >/dev/null || failed=1
  summary=$(jq -r '.summary' "$MBOT_SCRATCH/meta.json")
  MBOT_STAGE=(BOARD.md tasks inbox "$transcript" "$meta")
  MBOT_AUDIT_PATH=$transcript; MBOT_COMMIT_PREFIX="run($bot)"
  mbot_dream_publish "$failed"
  mbot_git add -A -- "${MBOT_STAGE[@]}"
  if ! mbot_git commit -q -m "$MBOT_COMMIT_PREFIX: $MBOT_RUN_ID $summary"; then
    mbot_mark_paused 'Commit failed; review the preserved workspace changes.'
    failed=1
  fi
  if ((failed)); then base_failures=$((base_failures+1)); else base_failures=0; fi
  printf '%s\n' "$base_failures" > "$MBOT_WS/.mbot/failures"
  if ((base_failures >= 3)); then mbot_mark_paused "Automatically paused after $base_failures consecutive failed runs."; fi
  if [[ $mode == dream && $failed == 0 && $MBOT_PUSH_AFTER_DREAM == 1 ]]; then mbot_push; fi
  jq -r 'map(select(.type=="final")) | last | .text // empty' "$MBOT_SCRATCH/clean-events.json"
  printf '%s %s: success=%s; record=%s\n' "$mode" "$MBOT_RUN_ID" "$((1-failed))" "$MBOT_WS/$MBOT_AUDIT_PATH"
  trap - ERR
  ((failed == 0))
}
