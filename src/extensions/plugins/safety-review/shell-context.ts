// The safety reviewer's view of the acting agent's own shells.
const MAX_SHELLS = 20;
const MAX_COMMAND_CHARS = 200;

export interface OwnedShell {
  id: string;
  command: string;
  status: string;
  mode?: string;
  pid?: number;
  pgid?: number;
}

/** Bounded shell-registry list, never an OS process table; advisory, not
 * permission to signal. Undefined means no registry exists. */
export function ownedShellContext(
  shells: readonly OwnedShell[] | undefined,
): string {
  if (!shells)
    return "Process snapshot: unavailable (shell registry could not be read safely).";
  if (!shells.length) return "Shells this agent started: none running.";
  const lines = [
    `Shells this agent started (Recurse shell registry; commands cut at ${MAX_COMMAND_CHARS} characters):`,
  ];
  for (const shell of shells.slice(0, MAX_SHELLS)) {
    const fields = [`id=${shell.id}`, `status=${shell.status}`];
    if (shell.mode) fields.push(`mode=${shell.mode}`);
    if (shell.pid !== undefined) fields.push(`pid=${shell.pid}`);
    if (shell.pgid !== undefined) fields.push(`pgid=${shell.pgid}`);
    // Invariant: JSON quoting keeps a command on one line so it cannot forge
    // prompt markers.
    const command = shell.command.slice(0, MAX_COMMAND_CHARS);
    fields.push(`command=${JSON.stringify(command)}`);
    lines.push(fields.join(" "));
  }
  if (shells.length > MAX_SHELLS)
    lines.push(`… ${shells.length - MAX_SHELLS} more shells not shown`);
  return lines.join("\n");
}
