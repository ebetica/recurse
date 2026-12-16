#!/usr/bin/env bash
# Runs the pinned everystate devDependency on the rows of cases.txt, as many at
# once as test:backend has workers; all checker output stays in scratch.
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
  printf '\n%s: exit=%s elapsed=%ss\n%s\n' "$name" "$status" "$((SECONDS - start))" \
    "$(awk '/Error:|No error has been found|states generated,|depth of|Finished in/' "$run/$name.log")"
  if [[ "$expected" = exhaust ]]; then
    [[ "$status" = 0 ]] && awk '/Model checking completed. No error has been found./ {ok=1} END {exit !ok}' "$run/$name.log"
  else
    [[ "$status" = 12 ]] && awk -v message="Error: Invariant $expected is violated" \
      'index($0, message) {ok=1} END {exit !ok}' "$run/$name.log"
  fi
}

run_trace() {
  local name=$1 model=$2 status=0 start=$SECONDS
  bun "$source_dir/../../tests/dev/model_trace.ts" "$model" "$checker" "$run" \
    > "$run/$name.log" 2>&1 || status=$?
  printf '\n%s: exit=%s elapsed=%ss\n%s\n' "$name" "$status" "$((SECONDS - start))" \
    "$(grep -E '^[A-Za-z]+(: [0-9]+ traces| negative control)' "$run/$name.log")"
  return "$status"
}

# Each case that ends as expected leaves a marker; the run passes only when
# every selected case has one, so a job that dies unreported still fails it.
passed() { touch "$run/$1.passed"; }
failed() {
  printf 'Unexpected result; inspect %s/%s.log\n%s\n' "$run" "$1" "$(tail -n 20 "$run/$1.log")" >&2
}
# Trace recordings run real tests in two chains, so at most two run at once
# beside the model cases: one for recordings that build web/dist and drive
# Chromium (a build must never replace files a running browser test serves),
# one for the rest, Permissions first because its conformance check is longest.
in_turn() {
  local item
  for item in "$@"; do
    run_trace "${item%|*}" "${item#*|}" && passed "${item%|*}" || failed "${item%|*}"
  done
}
max_jobs=$(bun "$source_dir/../../tests/dev/test_workers.ts")
start() {
  while (( $(jobs -rp | wc -l) >= max_jobs )); do wait -n || true; done
  "$@" &
}
browser=() backend=()
for row in "${rows[@]}"; do
  IFS='|' read -r name spec_path expected overrides <<< "$row"
  [[ "$expected" = trace ]] || continue
  model=$(basename "$spec_path" .tla)
  if [[ "$model" =~ ^(ArtifactEdit|ConversationRun|ViewportHolds)$ ]]; then browser+=("$name|$model")
  elif [[ "$model" = Permissions ]]; then backend=("$name|$model" "${backend[@]}")
  else backend+=("$name|$model")
  fi
done
(( ${#backend[@]} == 0 )) || start in_turn "${backend[@]}"
(( ${#browser[@]} == 0 )) || start in_turn "${browser[@]}"
for row in "${rows[@]}"; do
  IFS='|' read -r name spec_path expected overrides <<< "$row"
  [[ "$expected" = trace ]] || start eval 'run_case "$name" "$spec_path" "$expected" "$overrides" && passed "$name" || failed "$name"'
done
wait
failures=()
for row in "${rows[@]}"; do
  [[ -e "$run/${row%%|*}.passed" ]] || failures+=("${row%%|*}")
done
if (( ${#failures[@]} )); then
  printf '\nFAILED: %s\n' "${failures[*]}" >&2
  exit 1
fi
printf '\nPASS: fixed cases exhaust; buggy cases violate their expected invariant.\n'
