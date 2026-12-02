#!/usr/bin/env bash

mbot_role() {
  [[ $1 =~ ^[a-z][a-z0-9_-]{0,31}$ ]] || { mbot_error "invalid bot name: $1"; return 1; }
  [[ $1 == human ]] && return 0
  [[ -d $(mbot_path "bots/$1") ]] || { mbot_error "unknown bot: $1"; return 1; }
}
mbot_task_path() {
  [[ $1 =~ ^[0-9]{3,9}$ && $1 != 000 ]] || { mbot_error "invalid task id: $1"; return 1; }
  local file
  file=$(mbot_path "tasks/$1.md")
  [[ -f $file ]] || { mbot_error "task not found: $1"; return 1; }
  printf '%s\n' "$file"
}
mbot_result_section() {
  awk '/^## / {last=$0} END {exit last != "## 执行记录 / 结果"}' "$1" || { mbot_error 'task must end with 执行记录 / 结果 section'; return 1; }
}

# Lock spans read/modify/validate/commit; snapshots also work inside a Bot run.
mbot_transaction() {
  mbot_transaction_as human "$@"
}
mbot_transaction_as() {
  local prefix=$1
  shift
  local message=$1 action=$2 rel file snapshot
  local -a tx_git=(git -C "$MBOT_WS")
  [[ $prefix == human ]] || tx_git=(git -c core.hooksPath=/dev/null -c core.fsmonitor=false -C "$MBOT_WS")
  shift 2
  for rel in "${MBOT_CHANGED[@]}"; do
    file=$(mbot_path "$rel")
    if [[ ! -v MBOT_RUN_ID && -n $("${tx_git[@]}" status --porcelain -- "$rel") ]]; then
      mbot_error "uncommitted changes in $rel; commit or restore them first"; return 1
    fi
  done
  snapshot=$(mktemp -d "$MBOT_WS/.mbot/txn.XXXXXX")
  for rel in "${MBOT_CHANGED[@]}"; do
    file=$MBOT_WS/$rel
    mkdir -p -- "$snapshot/$(dirname -- "$rel")"
    [[ ! -e $file ]] || cp -p -- "$file" "$snapshot/$rel"
  done
  trap 'trap - ERR; for rel in "${MBOT_CHANGED[@]}"; do
    if [[ -f $snapshot/$rel ]]; then cp -p -- "$snapshot/$rel" "$MBOT_WS/$rel";
    else rm -f -- "$MBOT_WS/$rel"; fi
  done; if [[ ! -v MBOT_RUN_ID ]]; then "${tx_git[@]}" reset -q HEAD -- "${MBOT_CHANGED[@]}"; fi; rm -rf -- "$snapshot"' ERR
  "$action" "$@"
  if [[ ! -v MBOT_RUN_ID ]]; then
    "${tx_git[@]}" add -- "${MBOT_CHANGED[@]}"
    "${tx_git[@]}" commit -q --only -m "$prefix: $message" -- "${MBOT_CHANGED[@]}"
  fi
  trap - ERR
  rm -rf -- "$snapshot"
}
