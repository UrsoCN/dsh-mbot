#!/usr/bin/env bash

mbot_turn_save_settings() {
  local key
  for key in MBOT_MEMORY_MAX_LINES MBOT_MEMORY_MAX_CHARS MBOT_SOUL_MAX_CHARS MBOT_WIKI_MAX_LINES MBOT_BOARD_MAX_LINES MBOT_TIMEOUT; do
    printf '%s=%s\n' "$key" "${!key}"
  done > "$MBOT_SCRATCH/settings"
}

# A failed Host commit has already copied its own audit artifacts. Remove only
# exact private-snapshot copies before guard re-runs; modified copies remain
# subject to the normal violation/rollback rules. Nothing in HEAD is removed.
mbot_turn_retry_artifacts() {
  local intent=$MBOT_SCRATCH/commit-intent.json meta transcript rel source
  [[ -f $intent ]] || return 0
  jq -e --arg id "$MBOT_RUN_ID" --arg base "$MBOT_BASE" --arg ref "$MBOT_BASE_REF" '
    .parent==$base and .ref==$ref and (.tree|test("^([a-f0-9]{40}|[a-f0-9]{64})$"))
    and (.meta|test("^transcripts/[0-9]{4}-[0-9]{2}-[0-9]{2}/"+$id+"\\.meta\\.json$"))
    and .transcript==(.meta|sub("\\.meta\\.json$";".md")) and (.message|type)=="string"' "$intent" >/dev/null \
    || { mbot_error 'invalid saved commit intent; preserve recovery evidence'; return 1; }
  meta=$(jq -r .meta "$intent"); transcript=$(jq -r .transcript "$intent")
  while IFS= read -r rel && IFS= read -r source; do
    mbot_path "$rel" >/dev/null
    if [[ -f $MBOT_WS/$rel && ! -L $MBOT_WS/$rel && -f $MBOT_SCRATCH/$source && ! -L $MBOT_SCRATCH/$source ]] \
      && ! mbot_git cat-file -e "$MBOT_BASE:$rel" 2>/dev/null && cmp -s "$MBOT_WS/$rel" "$MBOT_SCRATCH/$source"; then
      rm -- "$MBOT_WS/$rel"
    fi
  done < <(printf '%s\n' "$meta" meta.json "$transcript" transcript.md ".mbot/runs/$MBOT_RUN_ID.jsonl" raw.jsonl ".mbot/runs/$MBOT_RUN_ID.session.jsonl" session-events.jsonl)
}

# Read-only validation shared by dry run and final settlement.
mbot_turn_saved_commit() {
  MBOT_RECOVERY_COMMIT= MBOT_RECOVERY_META=
  if [[ $(jq -r .phase "$ledger") == committed && ( ! -f $MBOT_SCRATCH/commit-intent.json || $(mbot_git rev-parse HEAD) == "$MBOT_BASE" ) ]]; then
    mbot_error 'committed turn HEAD or commit intent changed; review manually'; return 1
  fi
  if [[ -f $MBOT_SCRATCH/commit-intent.json && $(mbot_git rev-parse HEAD) != "$MBOT_BASE" ]]; then
    local commit meta intent=$MBOT_SCRATCH/commit-intent.json
    commit=$(mbot_git rev-parse HEAD); meta=$(jq -er .meta "$intent")
    jq -e --arg id "$MBOT_RUN_ID" --arg base "$MBOT_BASE" --arg ref "$MBOT_BASE_REF" '
      .parent==$base and .ref==$ref and (.tree|test("^([a-f0-9]{40}|[a-f0-9]{64})$"))
      and (.meta|test("^transcripts/[0-9]{4}-[0-9]{2}-[0-9]{2}/"+$id+"\\.meta\\.json$"))
      and .transcript==(.meta|sub("\\.meta\\.json$";".md")) and (.message|type)=="string"' "$intent" >/dev/null 2>&1 \
      || { mbot_error 'invalid saved commit intent'; return 1; }
    [[ $(mbot_git show -s --format=%P HEAD) == "$MBOT_BASE" && $(mbot_git rev-parse 'HEAD^{tree}') == "$(jq -r .tree "$intent")" \
      && $(mbot_git show -s --format=%B HEAD) == "$(jq -r .message "$intent")" \
      && $(mbot_git symbolic-ref -q HEAD || true) == "$MBOT_BASE_REF" && -z $(mbot_git status --porcelain) ]] \
      || { mbot_error 'HEAD does not match the saved turn commit; review manually'; return 1; }
    mbot_path "$meta" >/dev/null
    mbot_git show "$commit:$meta" | jq -e --arg id "$MBOT_RUN_ID" --arg base "$MBOT_BASE" --slurpfile header "$MBOT_SCRATCH/header.json" '
      .run_id==$id and .base_head==$base and (.success|type)=="boolean" and .runtime.kind=="managed-turn"
      and .runtime.bot_id==$header[0].botId and .runtime.session_id==$header[0].sessionId and .runtime.turn==$header[0].turn' >/dev/null
    if [[ $scope == agent-runtime ]]; then
      node "$MBOT_ROOT/bin/turn-runtime-recovery.mjs" --audit-existing "$MBOT_RUNTIME_RECOVERY_PROOF" "$MBOT_WS" "$commit"
    fi
    MBOT_RECOVERY_COMMIT=$commit
    MBOT_RECOVERY_META=$meta
  fi
}

mbot_turn_recover() {
  local ledger scratch actual key value role base_failures start settled=0 scope
  local -A limits=()
  ledger=$(mbot_turn_ledger)
  exec 8> "$(mbot_path .mbot/lock)"
  flock -n 8 || { mbot_error 'turn writer is active; cannot recover it'; return 1; }
  if [[ ! -e $ledger ]]; then printf '{"kind":"recovered","needed":false}\n'; return; fi
  [[ -f $ledger && ! -L $ledger ]] || { mbot_error 'invalid turn journal'; return 1; }
  scope=$(jq -r '.writerScope // ""' "$ledger")
  if [[ $scope == agent-runtime && -z ${MBOT_RUNTIME_RECOVERY_PROOF:-} ]]; then
    mbot_error 'Agent Runtime recovery needs the live Host and native Session/tool coordination; use /mbot recover or botctl recover'; return 1
  fi
  jq -e --arg workspace "$MBOT_WS" '(.schemaVersion==1 or .schemaVersion==2 or ((.schemaVersion==3 or .schemaVersion==4 or .schemaVersion==5 or .schemaVersion==6) and .writerScope=="agent-runtime")) and .workspace==$workspace and (.writerScope=="data-subprocesses" or .writerScope=="agent-runtime")
    and (.runId|type)=="string" and (.runId|test("^[0-9]{8}T[0-9]{6}Z-turn-[a-f0-9]{16}$"))
    and (.token|type)=="string" and (.token|test("^[a-f0-9]{64}$"))
    and (.scratch|type)=="string" and (.scratch|length)>0 and (.scratch|test("[\u0000\r\n]")|not)
    and (.scratchFormatVersion==null or .scratchFormatVersion==1)
    and (.bootId==null or ((.bootId|type)=="string" and (.bootId|test("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"))))
    and (.pid|type)=="number" and .pid>0 and (.pid|floor)==.pid
    and (.pidStart|type)=="string" and (.pidStart|test("^[0-9]+$"))
    and (.ownerPid|type)=="number" and .ownerPid>=0 and (.ownerPid|floor)==.ownerPid
    and (.ownerStart|type)=="string" and (.ownerPid==0 or (.ownerStart|test("^[0-9]+$")))
    and (.role|type)=="string" and .role!="human" and (.role|test("^[a-z][a-z0-9_-]{0,31}$"))
    and (.baseHead|type)=="string" and (.baseHead|test("^([a-f0-9]{40}|[a-f0-9]{64})$"))
    and (.baseRef|type)=="string" and (.startedAt|type)=="string"
    and (.startedMs|type)=="number" and .startedMs>0 and (.baseFailures|type)=="number" and .baseFailures>=0
    and (.phase=="active" or .phase=="abandoned" or .phase=="committing" or .phase=="committed")' "$ledger" >/dev/null 2>&1 \
    || { mbot_error 'invalid or incomplete turn journal; review manually'; return 1; }
  node "$MBOT_ROOT/bin/turn-state.mjs" --validate "$ledger" >/dev/null \
    || { mbot_error 'private turn snapshot is missing or unsafe; review manually'; return 1; }
  scratch=$(jq -r .scratch "$ledger")
  [[ -d $scratch && ! -L $scratch && $(stat -c '%u:%a' "$scratch") == "$UID:700" ]] || { mbot_error 'private turn snapshot is missing or unsafe; review manually'; return 1; }
  node "$MBOT_ROOT/bin/turn-snapshot.mjs" "$scratch"
  jq -e --slurpfile saved "$scratch/ledger.json" 'del(.phase)==($saved[0]|del(.phase))' "$ledger" >/dev/null 2>&1 \
    || { mbot_error 'turn journal does not match its private snapshot'; return 1; }
  jq -e --slurpfile saved "$scratch/ledger.json" --slurpfile token "$scratch/token.json" '
    .schemaVersion==1 and .kind=="begin" and .botId==$saved[0].botId and .sessionId==$saved[0].sessionId
    and .turn==$saved[0].turn and (.request|type)=="string" and (.request|contains("\u0000")|not)
    and (.requestIds|type)=="array" and all(.requestIds[]; type=="string" and length>0 and (test("[\u0000\r\n]")|not))
    and $token[0]==$saved[0].token' "$scratch/header.json" >/dev/null 2>&1 \
    || { mbot_error 'turn inputs do not match their private identity'; return 1; }
  node "$MBOT_ROOT/bin/turn-writers.mjs" "$ledger" "${MBOT_RECOVERY_OWNER:-0}" "${MBOT_RECOVERY_START:-}" "${MBOT_RUNTIME_RECOVERY_PROOF:-}" >/dev/null
  MBOT_SCRATCH=$scratch
  MBOT_GIT_DIR=$(jq -r .gitDir "$ledger")
  MBOT_GIT_INODE=$(jq -r .gitInode "$ledger")
  [[ $(realpath -e -- "$(git -C "$MBOT_WS" rev-parse --absolute-git-dir 2>/dev/null)" 2>/dev/null || true) == "$MBOT_GIT_DIR" ]] \
    || { mbot_error 'workspace Git binding changed; review manually'; return 1; }
  [[ $(realpath -e -- "$MBOT_GIT_DIR" 2>/dev/null || true) == "$MBOT_GIT_DIR" && $(stat -c '%d:%i' "$MBOT_GIT_DIR" 2>/dev/null || true) == "$MBOT_GIT_INODE" ]] \
    || { mbot_error 'turn Git identity changed; review manually'; return 1; }
  MBOT_LOCK_INODE=$(jq -r .lockInodes "$ledger")
  [[ $(stat -c '%d:%i' "$MBOT_WS/.mbot/lock" "$MBOT_WS/.mbot/botctl.lock" 2>/dev/null || true) == "$MBOT_LOCK_INODE" ]] \
    || { mbot_error 'turn lock identity changed; review manually'; return 1; }
  exec 9> "$(mbot_path .mbot/botctl.lock)"
  flock -n 9 || { mbot_error 'a data operation is still active; retry after it settles'; return 1; }
  MBOT_BASE=$(jq -r .baseHead "$ledger")
  MBOT_BASE_REF=$(jq -r .baseRef "$ledger")
  MBOT_RUN_ID=$(jq -r .runId "$ledger")
  MBOT_MODE=run
  MBOT_DOMAIN_TURN=0
  if [[ $(jq -r .schemaVersion "$ledger") =~ ^[456]$ ]]; then MBOT_DOMAIN_TURN=1; fi
  MBOT_STARTED=$(jq -r .startedAt "$ledger")
  start=$(jq -er .startedMs "$ledger")
  base_failures=$(jq -er .baseFailures "$ledger")
  role=$(jq -r .role "$ledger")
  while IFS='=' read -r key value; do
    case $key in MBOT_MEMORY_MAX_LINES|MBOT_MEMORY_MAX_CHARS|MBOT_SOUL_MAX_CHARS|MBOT_WIKI_MAX_LINES|MBOT_BOARD_MAX_LINES|MBOT_TIMEOUT) ;;
      *) mbot_error 'invalid saved turn settings'; return 1 ;; esac
    [[ $value =~ ^[1-9][0-9]{0,8}$ ]] || { mbot_error 'invalid saved turn limit'; return 1; }
    [[ ! -v limits[$key] ]] || { mbot_error 'duplicate saved turn limit'; return 1; }
    limits[$key]=$value
    printf -v "$key" '%s' "$value"
  done < "$scratch/settings"
  ((${#limits[@]}==6)) || { mbot_error 'missing saved turn limit'; return 1; }
  if [[ ${MBOT_RECOVERY_CHECK:-0} == 1 ]]; then
    mbot_turn_saved_commit
    if [[ -n $MBOT_RECOVERY_META ]]; then mbot_turn_outcome "$MBOT_WS/$MBOT_RECOVERY_META"; fi
    jq -cn --arg id "$MBOT_RUN_ID" --arg scope "$scope" '{kind:"recovery-check",ready:true,runId:$id,writerScope:$scope}'
    return
  fi
  # SIGKILL may leave an unexpired active permit. Fence it while holding both
  # locks, before restoring data; retries after a failed recovery stay fenced.
  if [[ $(jq -r .phase "$ledger") == active ]]; then mbot_turn_write_ledger abandoned; fi
  mbot_mark_paused 'Recovered managed turn; review status and audit before explicit resume.'
  # Keep evidence and pause on a second interruption, including after Git commit.
  trap 'mbot_mark_paused "Turn recovery interrupted; review and retry recovery." || true' EXIT
  mbot_turn_saved_commit
  if [[ -n $MBOT_RECOVERY_COMMIT ]]; then
    local commit=$MBOT_RECOVERY_COMMIT meta=$MBOT_RECOVERY_META
    mbot_turn_settle "$meta"
    settled=1
    rm -rf -- "$scratch"
    trap - EXIT
    jq -cn --arg id "$MBOT_RUN_ID" --arg head "$commit" --arg meta "$meta" --argjson success "$((1-failed))" --arg outcome "$turn_outcome" --arg effect "$failure_count_effect" \
      '{kind:"recovered",needed:true,alreadyCommitted:true,runId:$id,head:$head,meta:$meta,success:($success==1),outcome:$outcome,failureCountEffect:$effect}'
    return
  fi
  # The journal is a Host-owned control record: its abandoned phase is expected.
  for actual in ignored ignored/.mbot ignored/.mbot/runs; do
    [[ -d $scratch/$actual && ! -L $scratch/$actual ]] || { mbot_error 'unsafe ignored-file snapshot'; return 1; }
  done
  [[ ! -L $scratch/ignored/.mbot/runs/active-turn.json ]] || { mbot_error 'unsafe journal snapshot'; return 1; }
  cp -- "$ledger" "$scratch/ignored/.mbot/runs/active-turn.json"
  if [[ $scope == agent-runtime ]]; then
    node "$MBOT_ROOT/bin/turn-runtime-recovery.mjs" --materialize "$MBOT_RUNTIME_RECOVERY_PROOF" "$MBOT_WS"
    MBOT_RECOVERY_EVENTS=$scratch/runtime-recovery.events.jsonl
    MBOT_RECOVERY_FINISH=$scratch/runtime-recovery.finish.json
    if [[ $(jq -r .schemaVersion "$ledger") == 3 ]]; then MBOT_RECOVERY_LEDGER=$scratch/runtime-recovery.ledger.json; fi
  fi
  if [[ ! -f $scratch/finish.json && $scope != agent-runtime ]]; then
    jq -n --slurpfile token "$scratch/token.json" '{kind:"finish",token:$token[0],reason:{kind:"aborted",message:"Recovered interrupted turn"},text:""}' > "$scratch/finish.json"
  fi
  jq -e --slurpfile token "$scratch/token.json" '.token==$token[0] and (.reason.kind|type)=="string" and (.text|type)=="string"' "${MBOT_RECOVERY_FINISH:-$scratch/finish.json}" >/dev/null 2>&1 \
    || { mbot_error 'invalid saved turn completion; review and retry recovery'; return 1; }
  MBOT_RECOVERING=1
  mbot_turn_retry_artifacts
  mbot_turn_finalize
  rm -rf -- "$scratch"
  trap - EXIT
}
