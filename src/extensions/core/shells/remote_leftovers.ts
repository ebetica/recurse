// What a command on a remote environment leaves running in its process group:
// its wrapper there finds it, reports it and holds the group until it ended.
// Programs in a session of their own are not found. Lines are /proc's stat, or
// ps without /proc (macOS), where the outputs are unknown: always notify.
import type { Launched } from "./launch_sweep.ts";

// Sets `left` to "<tab>pid name" of each, and `self` if the list was readable.
const FIND = `find_left() {
  left= kind=quiet self=
  set -f; IFS='\n'
  for line in $(
    set +f
    export LC_ALL=C
    if [ -r /proc/self/stat ]; then exec grep -s " $$ " /proc/[0-9]*/stat
    else exec ps -A -o stat= -o ppid= -o pgid= -o pid= -o ucomm=; fi
  ); do
    IFS=' '; set -- \${line##*) }
    [ "$3" = $$ ] || continue
    case $line in
    /proc/*) pid=\${line#/proc/} pid=\${pid%%/*} name=\${line#*:} name=\${name#*(} name=\${name%)*} ;;
    *) pid=$4 name=$5 kind=notify ;;
    esac
    [ "$pid" = $$ ] && self=1 && continue
    case $2,$1 in $$,* | *,Z*) continue ;; esac
    left="$left\t$pid $name"
    for fd in /proc/$pid/fd/1 /proc/$pid/fd/2; do
      [ -e $fd ] && ! [ $fd -ef /dev/null ] && kind=notify
    done
  done
  IFS=' '
}`;

/** After the command: `mark` on stdout (never whole in this script), the report, then hold. */
export const reportAndHold = (
  mark: string,
) => `code=$? got=$RECURSE_SIGNAL tries=0
${FIND}
while find_left; [ -n "$left" ] && [ $tries -lt 10 ]; do sleep 0.02; tries=$((tries + 1)); done
printf '\\001%s\\001' '${mark.slice(1, -1)}'
printf '%s\\n' "$code $got $$\${left:+ $kind$left}" >&2
[ -z "$left" ] || until sleep 1; find_left; [ -z "$left" ] && [ -n "$self" ]; do :; done
exit "$code"`;

/** The processes `reportAndHold` listed, for a group `pgid`. */
export function parseLeft(
  text: string,
  pgid: number,
): Pick<Launched, "pid" | "pgid" | "name">[] {
  const entries = text.split("\t").filter((entry) => /^\d+ /.test(entry));
  return entries.map((entry) => {
    const [pid, ...name] = entry.split(" ");
    return { pid: Number(pid), pgid, name: name.join(" ") };
  });
}

/** Pass a stream on to `write` without `mark`; `reached` once all before it was passed on. */
export function cutMark(mark: string, write: (bytes: Uint8Array) => void) {
  const reached = Promise.withResolvers<void>();
  let held = new Uint8Array(0);
  let done = false;
  const pass = (bytes: Uint8Array) => {
    if (bytes.length > 0) write(bytes);
  };
  const end = () => {
    pass(held);
    held = new Uint8Array(0);
    reached.resolve();
  };
  const push = (bytes: Uint8Array) => {
    if (done) return pass(bytes);
    const joined = Buffer.concat([held, bytes]);
    const all = new Uint8Array(joined);
    const at = joined.indexOf(mark);
    if (at !== -1) {
      done = true;
      held = all.slice(0, at);
      end();
      return pass(all.subarray(at + mark.length));
    }
    let keep = Math.min(all.length, mark.length - 1);
    while (!mark.startsWith(joined.toString("latin1", all.length - keep)))
      keep--;
    held = all.slice(all.length - keep);
    pass(all.subarray(0, all.length - keep));
  };
  return { reached: reached.promise, push, end };
}
