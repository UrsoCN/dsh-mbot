#!/usr/bin/env bash

mbot_grants() {
  local path physical protected previous
  local -a roots
  MBOT_GRANTED=()
  [[ -n $MBOT_GRANTS ]] || return 0
  mbot_line "$MBOT_GRANTS" || { mbot_error 'MBOT_GRANTS must be a single line'; return 1; }
  [[ $MBOT_GRANTS != :* && $MBOT_GRANTS != *: && $MBOT_GRANTS != *::* ]] || { mbot_error 'MBOT_GRANTS contains an empty path'; return 1; }
  IFS=: read -r -a roots <<< "$MBOT_GRANTS"
  for path in "${roots[@]}"; do
    mbot_line "$path" && [[ $path == /* && -d $path ]] || { mbot_error "grant must be an existing absolute directory: $path"; return 1; }
    physical=$(realpath -e -- "$path")
    [[ $path == "$physical" ]] || { mbot_error "grant must use its physical path: $path"; return 1; }
    [[ $physical != / ]] || { mbot_error 'cannot grant filesystem root'; return 1; }
    for protected in "$MBOT_ROOT" "$MBOT_WS" "$(realpath -m -- "${DSH_HOME:-$HOME/.dsh}")" "$(realpath -m -- "$HOME/.dsh")"; do
      if [[ $physical == "$protected" || $physical == "$protected/"* || $protected == "$physical/"* ]]; then
        mbot_error "grant overlaps a protected directory: $path"; return 1
      fi
    done
    for previous in "${MBOT_GRANTED[@]}"; do
      [[ $previous != "$physical" ]] || { mbot_error "duplicate grant: $path"; return 1; }
    done
    MBOT_GRANTED+=("$physical")
  done
}
mbot_tick() {
  [[ $# == 0 ]] || { mbot_error 'usage: mbot tick'; return 1; }
  mbot_execute run chief "$(cat "$MBOT_ROOT/prompts/tick.md")" '' tick
}
