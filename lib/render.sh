#!/usr/bin/env bash

# Secrets travel on stdin/private files, never in process arguments.
mbot_capture_secrets() {
  local name file line value
  : > "$MBOT_SCRATCH/secrets.txt"
  while IFS= read -r name; do
    [[ $name =~ (API_KEY|TOKEN|PASSWORD|SECRET)$ ]] || continue
    printf '%s\n' "${!name}" >> "$MBOT_SCRATCH/secrets.txt"
  done < <(compgen -e)
  for file in "$MBOT_WS/.env" "${DSH_HOME:-$HOME/.dsh}/.env"; do
    [[ -f $file ]] || continue
    while IFS= read -r line || [[ -n $line ]]; do
      if [[ $line =~ ^(export[[:space:]]+)?[A-Z_]*(API_KEY|TOKEN|PASSWORD|SECRET)=(.*)$ ]]; then
        value=${BASH_REMATCH[3]}
        if [[ $value == \"*\" || $value == \'*\' ]]; then value=${value:1:${#value}-2}; fi
        printf '%s\n' "$value" >> "$MBOT_SCRATCH/secrets.txt"
      fi
    done < "$file"
  done
  jq -Rsc 'split("\n") | map(select(length >= 8)) | unique' < "$MBOT_SCRATCH/secrets.txt" > "$MBOT_SCRATCH/secrets.json"
}
mbot_scrub() {
  jq --slurpfile secrets "$MBOT_SCRATCH/secrets.json" '
    def redact: reduce $secrets[0][] as $s (. ; split($s) | join("[REDACTED]"))
      | gsub("sk-[A-Za-z0-9_-]{12,}"; "[REDACTED]")
      | gsub("(?<scheme>https?://)[^/@[:space:]]+@"; "\(.scheme)[REDACTED]@")
      | gsub("Bearer [A-Za-z0-9._~+/-]{8,}"; "Bearer [REDACTED]");
    walk(if type == "string" then redact elif type == "object" then with_entries(.key |= redact) else . end)'
}
