#!/usr/bin/env bash
# Temporary shell bridge to core/workspace/lint.js.

mbot_rows() {
  node "$MBOT_ROOT/bin/botctl-core.mjs" --board-rows "$MBOT_WS"
}

mbot_board_check() {
  node "$MBOT_ROOT/bin/botctl-core.mjs" --board-check "$MBOT_WS"
}

mbot_budget() {
  local file=$1 limit=$2 unit=$3
  node "$MBOT_ROOT/bin/botctl-core.mjs" --budget "$MBOT_WS" "${file#"$MBOT_WS/"}" "$limit" "$unit"
}

mbot_lint() {
  (
    export MBOT_MEMORY_MAX_LINES MBOT_MEMORY_MAX_CHARS MBOT_SOUL_MAX_CHARS
    export MBOT_WIKI_MAX_LINES MBOT_BOARD_MAX_LINES MBOT_TIMEOUT MBOT_DREAM_MAX_BYTES
    export MBOT_GRANTS MBOT_DSH MBOT_PUSH_AFTER_DREAM MBOT_PUSH_TIMEOUT MBOT_HEADLESS_SANDBOX
    node "$MBOT_ROOT/bin/botctl-core.mjs" --lint "$MBOT_WS"
  )
}
