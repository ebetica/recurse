// Pure bounded shell-liveness reminders and lifecycle formatting; no I/O or
// state. Equal timestamps retain live launch order or legacy snapshot order.
import { escapeReminderMarkers } from "../../../reminder_text.ts";

type BackgroundReminderStatus = "running" | "stopping";

export interface BackgroundReminderShell {
  id: string;
  command: string;
  status: BackgroundReminderStatus;
  startedAt: number;
  launchSequence?: number;
}

interface BackgroundReminderOptions {
  maxEntries?: number;
  maxBytes?: number;
  maxCommandChars?: number;
}

// Notification command cap; logs and trimmed output retain details.
const COMMAND_CHARS_IN_MESSAGES = 300;

const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const FORMAT_CONTROL_RE = /\p{Cf}/u;
const DEFAULT_BACKGROUND_REMINDER_MAX_ENTRIES = 12;
const DEFAULT_BACKGROUND_REMINDER_MAX_BYTES = 4096;
const DEFAULT_BACKGROUND_REMINDER_MAX_COMMAND_CHARS = 240;

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

// Middle-elide a line to maxLength including ellipsis, retaining head/tail.
// Shared by context reminders and lifecycle notices.
export function middleElide(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  const cap = Math.max(3, maxLength);
  const head = Math.max(1, Math.ceil((cap - 1) / 2));
  const tail = Math.max(1, cap - 1 - head);
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

function escapeCommand(command: string, maxLength: number): string {
  // Invariant: Escape reminder markers in commands so hidden context cannot
  // forge blocks.
  const visible = [
    ...escapeReminderMarkers(command.replace(ANSI_ESCAPE_RE, "")),
  ]
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      if (char === "\n") return "\\n";
      if (char === "\r") return "\\r";
      if (char === "\t") return "\\t";
      if (
        code < 0x20 ||
        (code >= 0x7f && code <= 0x9f) ||
        code === 0x2028 ||
        code === 0x2029 ||
        FORMAT_CONTROL_RE.test(char)
      ) {
        return `\\u${code.toString(16).padStart(4, "0")}`;
      }
      return char;
    })
    .join("");
  return JSON.stringify(middleElide(visible, Math.max(8, maxLength))) ?? '""';
}

// Bound and escape live-shell snapshots before the model boundary. Terminal
// shell state never enters this projection.
export function formatBackgroundShellReminder(
  shells: ReadonlyArray<BackgroundReminderShell>,
  options: BackgroundReminderOptions = {},
): string | undefined {
  if (shells.length === 0) return undefined;
  const maxEntries = Math.max(
    1,
    Math.floor(options.maxEntries ?? DEFAULT_BACKGROUND_REMINDER_MAX_ENTRIES),
  );
  const maxBytes = Math.max(
    128,
    Math.floor(options.maxBytes ?? DEFAULT_BACKGROUND_REMINDER_MAX_BYTES),
  );
  const maxCommandChars = Math.max(
    8,
    Math.floor(
      options.maxCommandChars ?? DEFAULT_BACKGROUND_REMINDER_MAX_COMMAND_CHARS,
    ),
  );
  const ordered = [...shells].sort(
    (a, b) =>
      a.startedAt - b.startedAt ||
      (a.launchSequence ?? 0) - (b.launchSequence ?? 0),
  );
  const heading = `Background shells still running (${ordered.length}):`;
  const lines = ordered
    .slice(0, maxEntries)
    .map(
      (shell) =>
        `- ${shell.id} (${shell.status}, ${fmtElapsed(Date.now() - shell.startedAt)}) ${escapeCommand(shell.command, maxCommandChars)}`,
    );
  let shown = 0;
  let output = heading;
  for (const line of lines) {
    const candidate = `${output}\n${line}`;
    if (byteLength(candidate) > maxBytes) break;
    output = candidate;
    shown++;
  }
  const omitted = ordered.length - shown;
  if (omitted > 0) {
    const suffix = `… and ${omitted} more`;
    while (shown > 0 && byteLength(`${output}\n${suffix}`) > maxBytes) {
      const lastBreak = output.lastIndexOf("\n");
      output = lastBreak >= 0 ? output.slice(0, lastBreak) : heading;
      shown--;
    }
    if (byteLength(`${output}\n${suffix}`) <= maxBytes) output += `\n${suffix}`;
  }
  return output;
}

interface StillRunningShell {
  id: string;
  command: string;
  pid: number | undefined;
  pgid: number | undefined;
  /** Ms since the shell was backgrounded (not since process start). */
  elapsedMs: number;
  logPath: string;
  /** Ran on a remote environment; its log stays on the server ("local"). */
  remote?: boolean;
  /** Already-truncated last log line, or "(no output yet)". */
  lastLine: string;
}

/**
 * Format one still-running block: elapsed time, pid/pgid, log path, last log
 * line, and the whole-group stop hint. The command is middle-elided.
 */
export function formatStillRunningShell(
  shell: StillRunningShell,
  maxCommandChars = 300,
): string {
  const pgid = shell.pgid === undefined ? "?" : String(shell.pgid);
  return `Shell \`${shell.id}\` (${middleElide(shell.command, maxCommandChars)}) still running \u2014 pid ${shell.pid}, pgid ${pgid}, ${fmtElapsed(shell.elapsedMs)} elapsed.\nStop it (whole group): kill -- -${pgid}\nLog: ${logRef(shell)}\nLast: ${shell.lastLine}`;
}

type ShellExit = {
  exitCode: number | null;
  signal: string | null;
  interrupted?: boolean;
};

export function exitDescription(shell: ShellExit, signal = shell.signal) {
  if (shell.interrupted)
    return "lost its connection; if it is still running there, Recurse stops it when the environment is back";
  return signal ? `killed by ${signal}` : `exited ${shell.exitCode}`;
}

/** Completion notice: how it ended, elapsed time, pid/pgid, log and output. */
export function formatShellCompletion(
  shell: Pick<
    StillRunningShell,
    "id" | "command" | "pid" | "pgid" | "logPath" | "remote"
  > &
    ShellExit & {
      /** Set when it is not the command but what it left running that ended. */
      left?: string;
      startedAt: number;
      endedAt?: number;
    },
  output: string,
): string {
  const how =
    shell.left && !shell.interrupted
      ? "— what it left running has ended"
      : exitDescription(shell);
  const elapsed = fmtElapsed(
    (shell.endedAt ?? shell.startedAt) - shell.startedAt,
  );
  return `Shell \`${shell.id}\` (${middleElide(shell.command, COMMAND_CHARS_IN_MESSAGES)}) ${how} after ${elapsed} (was pid ${shell.pid ?? "?"}, pgid ${shell.pgid ?? "?"}).\nLog: ${logRef(shell)}\n${output}`;
}

/** What a finished command left running, and how it ends. */
export function formatLeftovers(
  shell: {
    id: string;
    logPath: string;
    left?: "notify" | "quiet";
    environment?: { label: string };
  },
  running: readonly { pid: number; pgid: number; name: string }[],
): string {
  const names = running
    .slice(0, 5)
    .map(({ name, pid }) => `${name} (pid ${pid})`);
  if (running.length > names.length)
    names.push(`${running.length - names.length} more`);
  const on = shell.environment
    ? ` with environment: "${shell.environment.label}"`
    : "";
  const groups = [...new Set(running.map(({ pgid }) => `-${pgid}`))];
  return `Still running: ${names.join(", ")} \u2014 now background shell \`${shell.id}\`. You will ${shell.left === "quiet" ? "not " : ""}be notified when it ends. Stop it${on}: \`kill -- ${groups.join(" ")}\`. Log: ${logRef({ ...shell, remote: shell.environment !== undefined })}`;
}

/** Where a remote shell's log is read from: the server's own machine. */
export const LOG_ENVIRONMENT = ' environment: "local"';

/** The log path, naming the environment to read it with when it differs
 * from the one the command ran on. */
export function logRef(shell: { logPath: string; remote?: boolean }): string {
  return shell.remote
    ? `${shell.logPath} (read with${LOG_ENVIRONMENT})`
    : shell.logPath;
}

/** Human-friendly elapsed time: `12s`, `3m4s`, `1h2m`. */
function fmtElapsed(ms: number): string {
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60}m`;
}
