// JSON lines between the server and a child run via pi-env `openProcess`
// (hooks, search). With a `prefix`, only lines starting with it are messages,
// so a child's own stdout cannot forge one; other lines are dropped at once.
/** Feed stdout bytes; `onMessage` gets each complete message line, parsed. */
export function jsonLineReader(
  onMessage: (value: unknown) => void,
  prefix = "",
): (bytes: Uint8Array) => void {
  const decoder = new TextDecoder();
  let partial = "";
  return (bytes) => {
    const lines = (partial + decoder.decode(bytes, { stream: true })).split(
      "\n",
    );
    partial = lines.pop()!;
    // A partial line that can no longer become a message is dropped now.
    if (!partial.startsWith(prefix.slice(0, partial.length))) partial = "";
    for (const line of lines) {
      if (!line.startsWith(prefix)) continue;
      let value: unknown;
      try {
        value = JSON.parse(line.slice(prefix.length));
      } catch {
        continue;
      }
      onMessage(value);
    }
  };
}

/** One message line; the leading newline ends any partial stray output. */
export const jsonLine = (value: unknown, prefix = "") =>
  `${prefix ? "\n" : ""}${prefix}${JSON.stringify(value)}\n`;

/** Stdin by line; Bun's stream, as node:readline adds ~17 ms to a start. */
export async function* stdinLines(): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let partial = "";
  for await (const bytes of Bun.stdin.stream()) {
    const lines = (partial + decoder.decode(bytes, { stream: true })).split(
      "\n",
    );
    partial = lines.pop()!;
    yield* lines;
  }
  if (partial) yield partial;
}
