#!/usr/bin/env bash
# Runs the pinned everystate devDependency on the rows of cases.txt; all checker
# output stays in scratch.
# Usage: specs/tla/check.sh [all|trace|<case>|<group>], where a group is store
# or a model folder (conversation, tree, shell, relay, viewport, permissions) and runs that
# spec's model cases; <group>-trace cases conform recorded test traces.
set -euo pipefail

selected=${1:-all}
if (( $# > 1 )); then printf 'Expected at most one case name.\n' >&2; exit 2; fi
source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
rows=()
while read -r name spec expected overrides; do
  [[ -z "$name" || "$name" = '#'* ]] && continue
  spec_path=$(cd "$source_dir" && find . -name "$spec.tla")
  group=${spec_path#./}; group=${group%/*}; [[ "$group" = "$spec.tla" ]] && group=store
  if [[ "$selected" = all || "$selected" = "$name" ||
    ( "$expected" = trace && "$selected" = trace ) ||
    ( "$expected" != trace && "$selected" = "$group" ) ]]; then
    rows+=("$name|${spec_path#./}|$expected|$overrides")
  fi
done < "$source_dir/cases.txt"
if (( ${#rows[@]} == 0 )); then printf 'Unknown case: %s\n' "$selected" >&2; exit 2; fi

scratch=${RECURSE_AGENT_TMPDIR:-${TMPDIR:?Set TMPDIR to a private scratch directory}}
checker="$source_dir/../../node_modules/everystate/native/$(uname -s | tr A-Z a-z)-$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/')/everystate"
if [[ ! -x "$checker" ]]; then printf 'Run bun install: no everystate binary at %s\n' "$checker" >&2; exit 2; fi
run=$(mktemp -d "$scratch/store-lifecycle.XXXXXX")
find "$source_dir" -name '*.tla' -exec cp -- {} "$run/" \;
printf 'Logs and generated configs: %s\n' "$run"
"$checker" -version

run_case() {
  local name=$1 spec_path=$2 expected=$3 overrides=$4 model key line
  model=$(basename "$spec_path" .tla)
  local -A set=()
  for key in $overrides; do set[${key%%=*}]=${key#*=}; done
  while IFS= read -r line; do
    key=${line#"${line%%[! ]*}"}; key=${key%% *}
    if [[ "$line" = '  '* && -v "set[$key]" ]]; then line="  $key = ${set[$key]}"
    elif [[ "$key" = INVARIANTS && -v "set[INVARIANTS]" ]]; then line="INVARIANTS ${set[INVARIANTS]//,/ }"
    elif [[ "$key" = PROPERTY && -v "set[PROPERTY]" ]]; then continue
    fi
    printf '%s\n' "$line"
  done < "$source_dir/${spec_path%.tla}.cfg" > "$run/$name.cfg"

  local status=0 start=$SECONDS
  (cd "$run" && timeout 110 prlimit --as=$((3 << 30)) "$checker" -workers 1 \
    -config "$run/$name.cfg" "$model.tla") \
    > "$run/$name.log" 2>&1 || status=$?
  printf '\n%s: exit=%s elapsed=%ss\n' "$name" "$status" "$((SECONDS - start))"
  awk '/Error:|No error has been found|states generated,|depth of|Finished in/' "$run/$name.log"
  if [[ "$expected" = exhaust ]]; then
    [[ "$status" = 0 ]] && awk '/Model checking completed. No error has been found./ {ok=1} END {exit !ok}' "$run/$name.log"
  else
    [[ "$status" = 12 ]] && awk -v message="Error: Invariant $expected is violated" \
      'index($0, message) {ok=1} END {exit !ok}' "$run/$name.log"
  fi
}

for row in "${rows[@]}"; do
  IFS='|' read -r name spec_path expected overrides <<< "$row"
  if [[ "$expected" = trace ]]; then
    bun "$source_dir/../../tests/dev/model_trace.ts" "$(basename "$spec_path" .tla)" "$checker" "$run"
  elif ! run_case "$name" "$spec_path" "$expected" "$overrides"; then
    printf 'Unexpected model checker result; inspect %s/%s.log\n' "$run" "$name" >&2
    exit 1
  fi
done
printf '\nPASS: fixed cases exhaust; buggy cases violate their expected invariant.\n'
