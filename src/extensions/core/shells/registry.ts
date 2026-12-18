// Shell commands as pi-env daemon processes with foreground/background/monitor
// notices; the daemon kills a command's group when its main process exits.
// Timer and async failures fail open. modelStep("ShellHandoff", ...) records
// each shell's steps of specs/tla/shell/ShellHandoff.tla.

import { constants } from "node:os";
import {
  Connection,
  localDaemon,
  openProcess,
  type RemoteProcess,
} from "@earendil-works/pi-env";
import { modelStep } from "../../../utils";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_WAIT_SCHEDULE_SECONDS } from "./backoff.ts";
import { rewriteCommand } from "./rewrite.ts";
import { type AdviceKind, ReminderSpacing } from "../../../reminder_text.ts";
import { fileSize, readLastLine, readRange, trimFile } from "./fileio.ts";
import { capLines, splitCompleteLines } from "./lines.ts";
import {
  type RecordStatus,
  type RegistryStore,
  type ShellRecord,
  type CompletionRecord,
} from "./persist.ts";
import {
  formatBackgroundShellReminder,
  formatShellCompletion,
  formatStillRunningShell,
  type BackgroundReminderShell,
} from "./status.ts";
import { bashLaunch, trustedEnvironmentFile } from "./launch.ts";
import {
  clampLineLimit,
  DEFAULT_BYTE_BUDGET,
  DEFAULT_MAX_LINES,
  trimOutput,
} from "./trim.ts";

type ShellMode = "foreground" | "background" | "monitor";
type ShellStatus = "running" | "exited" | "killed" | "error";
type ShellLaunchError = "live-cap" | "spawn";

export interface ShellConfig {
  /** How long a foreground command blocks before being backgrounded (ms). */
  foregroundWaitMs: number;
  /** Byte budget for trimmed output returned/notified. */
  byteBudget: number;
  /** Max output lines shown (split between head and tail); capped at 2000. */
  lineLimit: number;
  /** Max characters per line before truncation. */
  maxLineLen: number;
  // Notice/wait intervals in seconds; repeat the last step indefinitely.
  scheduleSeconds: number[];
  /** Monitor flush interval (ms). */
  monitorFlushMs: number;
  /** Max lines delivered per monitor flush; overflow collapses to a summary. */
  monitorMaxLinesPerFlush: number;
  /** Grace period between SIGTERM and SIGKILL when killing (ms). */
  killGraceMs: number;
  /** Directory for per-shell log files. */
  logDir: string;
  /** Shell binary. */
  shell: string;
  /** Shell args for a command; `remote` keeps the server's env out. */
  shellArgs: (
    command: string,
    env: NodeJS.ProcessEnv,
    remote: boolean,
  ) => string[];
  /** Tail window for "last log line" sampling (bytes). */
  tailWindowBytes: number;
  /** Max bytes read per monitor flush (bounds work under a flooding writer). */
  monitorMaxChunkBytes: number;
  /** Max shells retained in the registry; oldest completed ones are evicted. */
  maxTrackedShells: number;
  // Detached live-group cap; foreground recovery remains usable.
  maxLiveShells: number;
  /** Rewrite live ownership records on this interval (ms), repairing loss. */
  ownershipHeartbeatMs: number;
  /** Remind the agent after this many silent milliseconds; 0 disables. */
  inactivityReminderMs: number;
  /** Runner-selected per-agent override file and its private parent. */
  environmentFile: string | undefined;
  agentTempDir: string | undefined;
}

const DEFAULT_CONFIG: ShellConfig = {
  foregroundWaitMs: 10_000,
  byteBudget: DEFAULT_BYTE_BUDGET,
  lineLimit: DEFAULT_MAX_LINES,
  maxLineLen: 500,
  scheduleSeconds: [...DEFAULT_WAIT_SCHEDULE_SECONDS],
  monitorFlushMs: 1000,
  monitorMaxLinesPerFlush: 50,
  killGraceMs: 3000,
  logDir: join(tmpdir(), "pi-bg-shell"),
  shell: "bash",
  shellArgs: (command: string) => ["-c", command],
  tailWindowBytes: 8192,
  monitorMaxChunkBytes: 128 * 1024,
  maxTrackedShells: 200,
  maxLiveShells: 9,
  ownershipHeartbeatMs: 30_000,
  inactivityReminderMs: 1_800_000,
  environmentFile: undefined,
  agentTempDir: undefined,
};

interface MonitorNotice {
  shellId: string;
  lines: string[];
}

export interface Notifier {
  // Deliver agent messages with durable ids for terminal notices.
  send(
    text: string,
    opts: {
      completion?: CompletionRecord;
      monitor?: MonitorNotice;
    },
  ): void;
  /** Report an internal error (fail-open; never propagated to the host). */
  error?(message: string): void;
}

export interface ShellEnvironment {
  /** A remote environment; output streams back into the shell's local log. */
  label: string;
  connection: Connection;
  /** Added to the environment's own environment. */
  env: Record<string, string>;
}

// Signals the wrapper records, so the exit status names what the group got.
const TRAPS =
  'sig=; for s in HUP INT QUIT TERM USR1 USR2 ALRM PIPE; do trap "sig=$s" "$s"; done;';

export interface Shell {
  id: string;
  /** The remote environment it runs on; absent on the registry's own environment. */
  environment?: ShellEnvironment;
  command: string;
  /** Whether the run dropped anti-patterns before spawn (see rewrite.ts). */
  hygieneDropped: boolean;
  mode: ShellMode;
  pid: number | undefined;
  pgid: number | undefined;
  startedAt: number;
  launchSequence: number;
  // Background entry time anchors the still-running cadence.
  backgroundedAt: number;
  endedAt: number | undefined;
  logPath: string;
  status: ShellStatus;
  exitCode: number | null;
  /** Killing signal name when terminated by a signal, else null. */
  signal: NodeJS.Signals | null;
  /** The wrapper's exit file: the command's exit code once it ends. */
  exitPath: string;
  /** Why a launch failed before spawn, when the error is actionable. */
  launchError?: ShellLaunchError;
  /** Native spawn failure, retained for an actionable tool result. */
  launchErrorMessage?: string;
  /** Whether completion should be pushed to the agent (vs returned inline). */
  notifyOnComplete: boolean;
  /** Max output lines frozen into this shell's completion (clamped 1..2000). */
  lineLimit: number;
  /** The daemon process; its group is gone once `exited` settles. */
  process: RemoteProcess | undefined;
  // timers / streaming state
  monitorTimer: ReturnType<typeof setTimeout> | undefined;
  ownershipTimer: ReturnType<typeof setInterval> | undefined;
  monitorPending: string;
  monitorPos: number;
  completed: boolean;
  /** Whether the current ownership record reached the atomic on-disk store. */
  recordPersisted: boolean;
  persistenceVersion?: number;
  /** Epoch ms of the latest successful live ownership write. */
  lastOwnershipPersistAt: number;
  /** Pending until the corresponding custom-message batch is acknowledged. */
  completion: CompletionRecord | undefined;
}

let idCounter = 0;

const GREP_WORD = /\bgrep\b/;
const FIND_WORD = /\bfind\b/;

/** A shell search that ran directly rather than filtering a pipeline. */
function nakedSearch(command: string, word: RegExp): boolean {
  return !command.includes("|") && word.test(command);
}

function shortId(): string {
  idCounter = (idCounter + 1) % 100000;
  const rand = Math.random().toString(36).slice(2, 6);
  return `${Date.now().toString(36).slice(-4)}${rand}${idCounter.toString(36)}`;
}

function slug(command: string): string {
  return (
    command
      .trim()
      .slice(0, 24)
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "cmd"
  );
}

export class ShellRegistry {
  readonly cfg: ShellConfig;
  private readonly notifier: Notifier;
  private readonly environmentFile: string | undefined;
  private readonly shells = new Map<string, Shell>();
  /** Bounded live index; terminal history may outlive this process view. */
  private readonly liveShells = new Map<string, Shell>();
  private readonly monitorFlushes = new WeakMap<Shell, Promise<void>>();
  private readonly outputReaders = new WeakMap<Shell, number>();
  private readonly initialized: Promise<void>;
  private readonly launches = new WeakMap<Shell, Promise<void>>();
  /** Settles once each launched shell has finished its exit handling. */
  private readonly exits = new WeakMap<Shell, Promise<void>>();
  // The environment shells run on; a registry without one owns a local daemon.
  private readonly connection: Connection;
  private readonly recentCommands: string[] = [];
  /** Every run() call; orders launches. */
  private totalRuns = 0;
  /** Spacing for this agent's shell reminders. */
  readonly reminders = new ReminderSpacing();
  private disposed = false;
  // On-disk mirror; absent until session id is known or when degraded.
  private store: RegistryStore | undefined;
  // Freeze live records at teardown so resume sees interrupted shells.
  private frozen = false;
  private readonly pendingPersists = new Map<string, Promise<boolean>>();
  private shutdownPromise: Promise<void> | undefined;
  private completionSequence = 0;
  private readonly exitWaiters = new Map<Shell, Set<() => void>>();

  constructor(
    notifier: Notifier,
    cfg: Partial<ShellConfig> = {},
    store?: RegistryStore,
    private readonly inputs: {
      ownerId?: string;
      environment?: () => Record<string, string>;
      /** Background scripts that share the live cap. */
      scripts?: () => number;
      connection?: Connection;
    } = {},
  ) {
    this.connection =
      inputs.connection ?? new Connection({ command: [localDaemon()] });
    this.cfg = { ...DEFAULT_CONFIG, ...cfg };
    this.notifier = notifier;
    this.environmentFile = trustedEnvironmentFile(
      this.cfg.environmentFile,
      this.cfg.agentTempDir,
    );
    this.store = store;
    this.initialized = fsPromises
      .mkdir(this.cfg.logDir, { recursive: true })
      .then(
        () => {},
        () => {},
      );
  }

  // Completion state shares the shell-liveness session directory.
  async acknowledgeCompletions(
    completionIds: readonly string[],
  ): Promise<boolean> {
    const store = this.store;
    if (!store) return false;
    for (const id of completionIds) modelStep("ShellHandoff", "RequestAck", id);
    const ok = await store.acknowledgeCompletions(completionIds);
    if (ok) {
      const ids = new Set(completionIds);
      for (const shell of this.shells.values()) {
        if (shell.completion && ids.has(shell.completion.id)) {
          shell.completion = undefined;
          modelStep("ShellHandoff", "FinishAck", shell.id);
        }
      }
      this.evict();
    }
    return ok;
  }

  // Persist current shell state unless the store is absent or frozen.
  private async persist(shell: Shell): Promise<boolean> {
    if (!this.store || this.frozen) return false;
    const version = (shell.persistenceVersion ?? 0) + 1;
    shell.persistenceVersion = version;
    const requestedAt = Date.now();
    let pending: Promise<boolean> | undefined;
    try {
      pending = this.store.write(toRecord(shell, this.inputs.ownerId));
      this.pendingPersists.set(shell.id, pending);
      const ok = await pending;
      if (shell.persistenceVersion === version) {
        shell.recordPersisted = ok;
        if (ok) shell.lastOwnershipPersistAt = requestedAt;
      }
      return ok;
    } catch (err) {
      if (shell.persistenceVersion === version) shell.recordPersisted = false;
      this.reportError(err);
      return false;
    } finally {
      if (pending && this.pendingPersists.get(shell.id) === pending)
        this.pendingPersists.delete(shell.id);
    }
  }

  /** Settle accepted snapshots before handoff or a foreground result. */
  async flushPersistence(shell: Shell): Promise<void> {
    await this.store?.flush(shell.id);
    modelStep("ShellHandoff", "Flush", shell.id);
  }

  // Retry missing records.
  private refreshOwnershipRecord(shell: Shell): void {
    if (
      shell.completed ||
      shell.status !== "running" ||
      this.pendingPersists.has(shell.id)
    )
      return;
    const heartbeatDue =
      Date.now() - shell.lastOwnershipPersistAt >=
      this.cfg.ownershipHeartbeatMs;
    if (!shell.recordPersisted || heartbeatDue) {
      this.persist(shell);
      modelStep("ShellHandoff", "Snapshot", shell.id);
    }
  }

  // Stop a launch whose shell task could not be recorded rather than let it
  // run untracked.
  async discardUnowned(shell: Shell): Promise<void> {
    shell.notifyOnComplete = false;
    this.clearTimers(shell);
    shell.process?.close();
    await this.exits.get(shell);
    await this.removePersist(shell.id);
    this.shells.delete(shell.id);
    await this.pruneStore();
  }

  /** Drop a shell's on-disk record (no-op without a store / when frozen). */
  private async removePersist(id: string): Promise<void> {
    if (!this.store || this.frozen) return;
    try {
      await this.store.remove(id);
    } catch {}
  }

  // Guard callbacks so thrown errors cannot escape to the host.
  private safe(fn: () => void | Promise<void>): void {
    try {
      void Promise.resolve(fn()).catch((err) => this.reportError(err));
    } catch (err) {
      this.reportError(err);
    }
  }

  private reportError(err: unknown): void {
    try {
      this.notifier.error?.(err instanceof Error ? err.message : String(err));
    } catch {
      // Invariant: A failed notifier must not propagate diagnostic errors.
    }
  }

  private notify(
    text: string,
    completion?: CompletionRecord,
    monitor?: MonitorNotice,
  ): void {
    try {
      this.notifier.send(text, { completion, monitor });
    } catch (err) {
      this.reportError(err);
    }
  }

  /** Persist a terminal notice before exposing it to the in-memory pi queue. */
  private async queueCompletion(
    shell: Shell,
    message: string,
  ): Promise<CompletionRecord> {
    const completion: CompletionRecord = {
      id: shell.id,
      message,
      createdAt: Date.now(),
      sequence: ++this.completionSequence,
    };
    shell.completion = completion;
    await this.persist(shell);
    return completion;
  }

  get(id: string): Shell | undefined {
    return this.shells.get(id);
  }

  /** Running, uncompleted background and monitor shells. */
  *runningDetached(): Generator<Shell> {
    for (const shell of this.liveShells.values()) {
      if (shell.completed || shell.status !== "running") continue;
      if (shell.mode !== "background" && shell.mode !== "monitor") continue;
      yield shell;
    }
  }

  private liveBackgroundShellCount(): number {
    let count = this.inputs.scripts?.() ?? 0;
    for (const _shell of this.runningDetached()) count++;
    return count;
  }

  private liveShellCap(): number {
    return Math.max(1, Math.floor(this.cfg.maxLiveShells));
  }

  /** Spaced hygiene advice for a run whose rewrite dropped something. */
  commandHygieneNote(shell: Shell): string | undefined {
    return shell.hygieneDropped
      ? this.reminders.advice("shell-hygiene")
      : undefined;
  }

  /** Record one invocation and return bounded-loop guidance for its result. */
  commandAdvisories(command: string): string[] {
    this.recentCommands.push(command);
    if (this.recentCommands.length > 3) this.recentCommands.shift();
    if (this.recentCommands.length < 3) return [];
    const kinds: AdviceKind[] = [];
    if (this.recentCommands.every((item) => item === command))
      kinds.push("loop");
    if (this.recentCommands.every((item) => item.startsWith("cd ")))
      kinds.push("cd");
    if (this.recentCommands.every((item) => nakedSearch(item, GREP_WORD)))
      kinds.push("grep");
    if (this.recentCommands.every((item) => nakedSearch(item, FIND_WORD)))
      kinds.push("find");
    return kinds.flatMap((kind) => this.reminders.advice(kind) ?? []);
  }

  // Whether this foreground shell may become detached.
  canBackgroundify(shell: Shell): boolean {
    if (shell.completed || shell.mode !== "foreground") return true;
    return this.hasDetachedSlot();
  }

  /** Whether one more background shell or script fits the live cap. */
  hasDetachedSlot(): boolean {
    return this.liveBackgroundShellCount() < this.liveShellCap();
  }

  /** Bounded recovery instructions when no detached slot is available. */
  liveShellCapMessage(): string {
    const count = this.liveBackgroundShellCount();
    const reminder = this.backgroundShellReminder();
    return `Live background-shell limit reached (${count}/${this.liveShellCap()}). Wait for an existing completion, inspect an existing log, or kill an existing process group using its reported pgid; do not launch another sleep/poll shell.${reminder ? `\n${reminder}` : ""}`;
  }

  // Spaced snapshot of live background shells. Exclude the just-announced
  // launch so reminders name only other live shells; completion/limit paths
  // exclude none.
  backgroundShellReminder(excludeId?: string): string | undefined {
    const shells: BackgroundReminderShell[] = [];
    for (const shell of this.runningDetached()) {
      if (excludeId !== undefined && shell.id === excludeId) continue;
      shells.push({
        id: shell.id,
        command: shell.command,
        status: "running",
        startedAt: shell.startedAt,
        launchSequence: shell.launchSequence,
      });
    }
    const snapshot = formatBackgroundShellReminder(shells);
    return snapshot === undefined
      ? undefined
      : this.reminders.status(
          "background-shells",
          snapshot,
          shells.map((shell) => shell.id),
        );
  }

  /** Keep a log until its output consumer finishes, including nested reads.
   * exitPin: finishExit's pin, whose model steps are Exit and Release. */
  retainOutput(shell: Shell, exitPin = false): Disposable {
    this.outputReaders.set(shell, (this.outputReaders.get(shell) ?? 0) + 1);
    if (!exitPin) modelStep("ShellHandoff", "BeginRead", shell.id);
    let released = false;
    return {
      [Symbol.dispose]: () => {
        if (released) return;
        released = true;
        if (exitPin) modelStep("ShellHandoff", "Release", shell.id);
        else modelStep("ShellHandoff", "EndRead", shell.id);
        const remaining = this.outputReaders.get(shell)! - 1;
        if (remaining > 0) this.outputReaders.set(shell, remaining);
        else {
          this.outputReaders.delete(shell);
          if (shell.completed) this.evict();
        }
      },
    };
  }

  // Trim the log to the shell's line limit or override, at most 2000.
  async trimmedOutput(
    shell: Shell,
    { limit, completion }: { limit?: number; completion?: boolean } = {},
  ): Promise<string> {
    using _output = this.retainOutput(shell);
    return (
      await trimFile(shell.logPath, {
        completion,
        byteBudget: this.cfg.byteBudget,
        maxLines: limit ?? shell.lineLimit,
        maxLineLen: this.cfg.maxLineLen,
        logPath: shell.logPath,
      })
    ).text;
  }

  // Track a shell immediately; waitForLaunch includes asynchronous log setup.
  // toolCallId keys publish ownership.
  run(
    command: string,
    mode: ShellMode,
    cwd: string,
    lineLimit?: number,
    toolCallId?: string,
    environment?: ShellEnvironment,
  ): Shell {
    this.totalRuns++;
    // Invariant: Persist the executed hygiene-rewritten command; the caller
    // surfaces commandHygieneNote when patterns are removed.
    const hygiene = rewriteCommand(command);
    command = hygiene.command;
    const id = shortId();
    const base = join(this.cfg.logDir, `${slug(command)}-${id}`);
    const shell: Shell = {
      id,
      ...(environment ? { environment: environment } : {}),
      command,
      hygieneDropped: hygiene.dropped,
      mode,
      pid: undefined,
      pgid: undefined,
      startedAt: Date.now(),
      launchSequence: this.totalRuns,
      backgroundedAt: Date.now(),
      endedAt: undefined,
      logPath: `${base}.log`,
      exitPath: `${base}.exit`,
      status: "running",
      exitCode: null,
      signal: null,
      notifyOnComplete: mode !== "foreground",
      lineLimit: clampLineLimit(lineLimit, this.cfg.lineLimit),
      process: undefined,
      monitorTimer: undefined,
      ownershipTimer: undefined,
      monitorPending: "",
      monitorPos: 0,
      completed: false,
      recordPersisted: false,
      lastOwnershipPersistAt: 0,
      completion: undefined,
    };
    if (
      mode !== "foreground" &&
      this.liveBackgroundShellCount() >= this.liveShellCap()
    ) {
      shell.status = "error";
      shell.launchError = "live-cap";
      this.markCompleted(shell);
      shell.endedAt = Date.now();
      return shell;
    }
    this.shells.set(id, shell);
    this.liveShells.set(id, shell);
    if (this.frozen || this.disposed) {
      shell.status = "error";
      this.markCompleted(shell);
      shell.endedAt = Date.now();
      this.liveShells.delete(id);
      return shell;
    }

    let env: NodeJS.ProcessEnv;
    let args: string[];
    try {
      env = { ...(environment?.env ?? this.inputs.environment?.()) };
      // Invariant: Capture call-scoped arguments before asynchronous log setup.
      args = bashLaunch(
        command,
        env,
        // The override file is on the server's disk.
        environment ? undefined : this.environmentFile,
        toolCallId,
        (text, launchEnv) =>
          this.cfg.shellArgs(text, launchEnv, environment !== undefined),
      );
    } catch (error) {
      this.failLaunch(shell, error);
      return shell;
    }
    const launch = this.launch(shell, cwd, args, env);
    this.launches.set(shell, launch);
    void launch.catch((error) => this.reportError(error));
    return shell;
  }

  private failLaunch(shell: Shell, error: unknown): void {
    shell.status = "error";
    shell.launchError = "spawn";
    shell.launchErrorMessage =
      error instanceof Error ? error.message : String(error);
    this.markCompleted(shell);
    shell.endedAt = Date.now();
    this.liveShells.delete(shell.id);
    this.reportError(error);
  }

  private async launch(
    shell: Shell,
    cwd: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ): Promise<void> {
    await this.initialized;
    if (this.frozen || this.disposed || shell.completed) {
      this.abortShell(shell);
      return;
    }
    let proc: RemoteProcess;
    let written = Promise.resolve();
    let status = "";
    const decoder = new TextDecoder();
    try {
      await fsPromises.appendFile(shell.logPath, "");
      // Invariant: Shutdown or cancellation during log setup starts nothing.
      if (this.frozen || this.disposed || shell.completed) {
        this.abortShell(shell);
        return;
      }
      // Invariant: The wrapper logs output and records the exit code in files,
      // never through this connection. It catches group signals: it records
      // which arrived and outlives a TERM, whose group kill on wrapper exit
      // would skip the grace.
      const defined = Object.fromEntries(
        Object.entries(env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      );
      // On a remote environment, output streams back into the local log and the
      // exit line comes on stderr; the log files stay on this server.
      proc = shell.environment
        ? await openProcess(shell.environment.connection, {
            cwd,
            argv: [
              "/bin/sh",
              "-c",
              `${TRAPS} "$@" </dev/null 2>&1; code=$?; echo "$code $sig" >&2; exit "$code"`,
              "sh",
              this.cfg.shell,
              ...args,
            ],
            env: defined,
            inheritEnv: true,
            onStdout: (bytes) => {
              written = written.then(() =>
                fsPromises.appendFile(shell.logPath, bytes).catch(() => {}),
              );
            },
            onStderr: (bytes) => (status += decoder.decode(bytes)),
          })
        : await openProcess(this.connection, {
            cwd,
            argv: [
              "/bin/sh",
              "-c",
              `${TRAPS} log=$1 exit=$2; shift 2; "$@" </dev/null >>"$log" 2>&1; code=$?; echo "$code $sig" >"$exit.tmp" && mv "$exit.tmp" "$exit"; exit "$code"`,
              "sh",
              shell.logPath,
              shell.exitPath,
              this.cfg.shell,
              ...args,
            ],
            env: defined,
            inheritEnv: false,
            onStdout: () => {},
            onStderr: () => {},
          });
    } catch (error) {
      this.failLaunch(shell, error);
      if (shell.notifyOnComplete) {
        const message = `Shell \`${shell.id}\` failed to start: ${shell.launchErrorMessage}`;
        this.notify(message, await this.queueCompletion(shell, message));
      } else await this.persist(shell);
      this.evict();
      return;
    }
    shell.process = proc;
    shell.pid = proc.pid;
    shell.pgid = proc.pid;
    this.exits.set(
      shell,
      proc.exited
        .finally(async () => {
          await written;
          const line = /^\d+ [A-Z0-9]*$/m.exec(status)?.[0];
          if (line !== undefined)
            await fsPromises.writeFile(shell.exitPath, `${line}\n`);
        })
        .then(
          (code) => this.finishExit(shell, code),
          () => this.finishExit(shell, null),
        )
        .catch((error) => this.reportError(error)),
    );
    if (this.frozen || this.disposed || shell.completed) {
      shell.notifyOnComplete = false;
      proc.close();
      return;
    }
    this.persist(shell);
    modelStep("ShellHandoff", "Spawn", shell.id);

    if (shell.mode === "monitor") {
      this.startOwnershipHeartbeat(shell);
      this.startMonitor(shell);
    } else if (shell.mode === "background") {
      this.startOwnershipHeartbeat(shell);
    }
  }

  // Reported after the daemon kills the group. The exit file holds the code
  // and any signal the group got; the code is a signal death only when it is
  // 128 plus that signal. Without the file a signal killed the wrapper and the
  // daemon's 128 + n names it. A signal to the main process alone is a code.
  private async finishExit(shell: Shell, code: number | null): Promise<void> {
    if (shell.completed) return;
    let recorded: { code: number; signal: string } | undefined;
    try {
      const text = await fsPromises.readFile(shell.exitPath, "utf8");
      const match = /^(\d+) ([A-Z0-9]*)\n?$/.exec(text);
      if (match) recorded = { code: Number(match[1]), signal: match[2]! };
    } catch {}
    if (shell.completed) return;
    const status = recorded?.code ?? code ?? 128 + constants.signals.SIGKILL;
    const named = Object.entries(constants.signals).find(
      ([name, number]) =>
        number === status - 128 &&
        (recorded === undefined || `SIG${recorded.signal}` === name),
    )?.[0] as NodeJS.Signals | undefined;
    const signal = named ?? null;
    this.markCompleted(shell);
    shell.endedAt = Date.now();
    shell.exitCode = signal ? null : status;
    shell.signal = signal;
    if (shell.status === "running") shell.status = signal ? "killed" : "exited";
    this.clearTimers(shell);
    this.liveShells.delete(shell.id);

    // The exit pin ends as Release, after notifying or storing the record.
    using _output = this.retainOutput(shell, true);
    modelStep("ShellHandoff", "Exit", shell.id);
    if (shell.mode === "monitor") {
      await this.monitorFlushes.get(shell);
      await this.flushMonitor(shell);
    }

    if (shell.notifyOnComplete) {
      const out = await this.trimmedOutput(shell, { completion: true });
      const message = formatShellCompletion(
        { ...shell, remote: shell.environment !== undefined },
        out,
      );
      const queued = this.queueCompletion(shell, message);
      modelStep("ShellHandoff", "Format", shell.id);
      const completion = await queued;
      modelStep("ShellHandoff", "Notify", shell.id);
      this.notify(message, completion);
    } else {
      const stored = this.persist(shell);
      modelStep("ShellHandoff", "Finish", shell.id);
      await stored;
    }
  }

  // Evict oldest completed shells/logs over the cap, never running shells.
  // Prune on-disk records on every terminal transition, even below the cap.
  private evict(): void {
    const cap = Math.max(1, this.cfg.maxTrackedShells);
    if (this.shells.size > cap) {
      const completed = [...this.shells.values()]
        .filter(
          (s) =>
            s.completed &&
            !this.outputReaders.has(s) &&
            (!this.store || !s.completion),
        )
        .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
      let over = this.shells.size - cap;
      for (const s of completed) {
        if (over <= 0) break;
        this.shells.delete(s.id);
        this.removePersist(s.id);
        modelStep("ShellHandoff", "Evict", s.id);
        try {
          // oxlint-disable-next-line no-restricted-properties -- known: main-thread shell log lifecycle filesystem operation
          fs.unlinkSync(s.logPath);
          // oxlint-disable-next-line no-restricted-properties -- known: main-thread shell log lifecycle filesystem operation
          fs.unlinkSync(s.exitPath);
        } catch {}
        over--;
      }
    }

    this.pruneStore();
  }

  /** Best-effort on-disk prune; never throws and respects the frozen state. */
  private async pruneStore(): Promise<void> {
    if (this.store && !this.frozen) {
      try {
        await this.store.prune();
      } catch {}
    }
  }

  // Wait for log preparation and the daemon's start or failure.
  async waitForLaunch(shell: Shell, signal?: AbortSignal): Promise<void> {
    const abort = () => this.abortShell(shell);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    try {
      await this.launches.get(shell);
    } finally {
      if (signal?.aborted) abort();
      signal?.removeEventListener("abort", abort);
    }
  }

  /**
   * Await foreground completion for up to `ms`, resolving "exited" if the
   * process finished or "timeout" if it is still running.
   */
  async waitForExit(shell: Shell, ms: number): Promise<"exited" | "timeout"> {
    await this.waitForLaunch(shell);
    if (shell.completed || shell.status !== "running" || !shell.process) {
      return Promise.resolve("exited");
    }
    // Invariant: Wake on the completion transition itself, never a poll.
    return new Promise((resolve) => {
      const waiters = this.exitWaiters.get(shell) ?? new Set();
      this.exitWaiters.set(shell, waiters);
      const exited = () => {
        clearTimeout(timeout);
        resolve("exited");
      };
      waiters.add(exited);
      const timeout = setTimeout(() => {
        waiters.delete(exited);
        if (waiters.size === 0 && this.exitWaiters.get(shell) === waiters)
          this.exitWaiters.delete(shell);
        resolve("timeout");
      }, ms);
      timeout.unref?.();
    });
  }

  /** The one terminal transition; wakes waitForExit callers. */
  private markCompleted(shell: Shell): void {
    shell.completed = true;
    const waiters = this.exitWaiters.get(shell);
    this.exitWaiters.delete(shell);
    for (const exited of waiters ?? []) exited();
  }

  /** Transition a still-running foreground shell into background mode. */
  backgroundify(shell: Shell): boolean {
    if (shell.completed || shell.mode === "monitor") return true;
    if (!this.canBackgroundify(shell)) return false;
    if (shell.mode === "foreground") {
      // Spec: Still-running cadence starts at backgrounding, not spawn.
      shell.backgroundedAt = Date.now();
    }
    shell.mode = "background";
    shell.notifyOnComplete = true;
    this.startOwnershipHeartbeat(shell);
    // Invariant: Persist mode changes so replacement processes do not treat
    // detached shells as foreground calls.
    this.persist(shell);
    modelStep("ShellHandoff", "Background", shell.id);
    return true;
  }

  // Still-running block shared with wait timeout answers.
  async stillRunningText(shell: Shell): Promise<string> {
    using _output = this.retainOutput(shell);
    let last = "";
    try {
      last = await readLastLine(shell.logPath, this.cfg.tailWindowBytes);
    } catch {}
    return formatStillRunningShell({
      id: shell.id,
      command: shell.command,
      pid: shell.pid,
      pgid: shell.pgid,
      elapsedMs: Date.now() - shell.backgroundedAt,
      logPath: shell.logPath,
      remote: shell.environment !== undefined,
      lastLine: last
        ? truncateForNotice(last, this.cfg.maxLineLen)
        : "(no output yet)",
    });
  }

  // Live detached-shell blocks for wait timeout answers.
  async stillRunningLines(): Promise<string[]> {
    const lines: string[] = [];
    for (const shell of this.runningDetached()) {
      lines.push(await this.stillRunningText(shell));
    }
    return lines;
  }

  private startOwnershipHeartbeat(shell: Shell): void {
    if (shell.ownershipTimer || shell.completed) return;
    const timer = setInterval(
      () => this.safe(() => this.refreshOwnershipRecord(shell)),
      this.cfg.ownershipHeartbeatMs,
    );
    timer.unref?.();
    shell.ownershipTimer = timer;
  }

  private startMonitor(shell: Shell): void {
    const timer = setInterval(() => {
      if (!this.monitorFlushes.has(shell))
        this.safe(() => this.flushMonitor(shell));
    }, this.cfg.monitorFlushMs);
    timer.unref?.();
    shell.monitorTimer = timer;
  }

  private flushMonitor(shell: Shell): Promise<void> {
    const pending = this.monitorFlushes.get(shell);
    if (pending) return pending;
    modelStep("ShellHandoff", "BeginMonitor", shell.id);
    const reading = this.readMonitor(shell)
      .catch((error) => this.reportError(error))
      .finally(() => {
        this.monitorFlushes.delete(shell);
        modelStep("ShellHandoff", "EndMonitor", shell.id);
      });
    this.monitorFlushes.set(shell, reading);
    return reading;
  }

  /** Read newly-appended complete lines and deliver a bounded batch. */
  private async readMonitor(shell: Shell): Promise<void> {
    this.refreshOwnershipRecord(shell);
    const size = await fileSize(shell.logPath);
    if (size > shell.monitorPos) {
      let skippedBytes = 0;
      // Invariant: Skip huge backlogs to the newest window, dropping the
      // partial line at the byte cut.
      const backlog = size - shell.monitorPos;
      if (backlog > this.cfg.monitorMaxChunkBytes) {
        const newPos = size - this.cfg.monitorMaxChunkBytes;
        skippedBytes = newPos - shell.monitorPos;
        shell.monitorPos = newPos;
        shell.monitorPending = "";
      }
      const want = Math.min(
        size - shell.monitorPos,
        this.cfg.monitorMaxChunkBytes,
      );
      let chunk = await readRange(shell.logPath, shell.monitorPos, want);
      // Invariant: Advance by requested bytes, not decoded length; multibyte
      // boundary cuts otherwise cause drift.
      shell.monitorPos += want;
      if (skippedBytes > 0) {
        const nl = chunk.indexOf("\n");
        chunk = nl >= 0 ? chunk.slice(nl + 1) : "";
        const skipped = `… skipped ~${skippedBytes} bytes (writer outpacing monitor)`;
        this.notify(`[monitor ${shell.id}] ${skipped}`, undefined, {
          shellId: shell.id,
          lines: [skipped],
        });
      }
      const { lines, pending } = splitCompleteLines(
        shell.monitorPending,
        chunk,
      );
      shell.monitorPending = pending;
      // Invariant: Bound unterminated line buffers; force-emit/reset before
      // memory grows without limit.
      const pendingCap = Math.max(4096, this.cfg.maxLineLen * 4);
      if (shell.monitorPending.length > pendingCap) {
        lines.push(shell.monitorPending);
        shell.monitorPending = "";
      }
      if (lines.length > 0) {
        const trimmed = lines.map((l) =>
          truncateForNotice(l, this.cfg.maxLineLen),
        );
        const { shown, omitted } = capLines(
          trimmed,
          this.cfg.monitorMaxLinesPerFlush,
        );
        const delivered =
          omitted > 0 ? [...shown, `… ${omitted} more lines`] : shown;
        this.notify(
          `[monitor ${shell.id}]\n${delivered.join("\n")}`,
          undefined,
          {
            shellId: shell.id,
            lines: delivered,
          },
        );
      }
    }
  }

  private clearTimers(shell: Shell): void {
    if (shell.monitorTimer) {
      clearInterval(shell.monitorTimer);
      shell.monitorTimer = undefined;
    }
    if (shell.ownershipTimer) {
      clearInterval(shell.ownershipTimer);
      shell.ownershipTimer = undefined;
    }
  }

  /** Cancel pending launches; abort only foreground processes. */
  abortShell(shell: Shell): void {
    if (!shell.process) {
      shell.status = "error";
      shell.launchError = "spawn";
      shell.launchErrorMessage = "Command was canceled before launch.";
      this.markCompleted(shell);
      shell.endedAt ??= Date.now();
      this.liveShells.delete(shell.id);
      return;
    }
    if (shell.mode !== "foreground") return;
    shell.notifyOnComplete = false;
    this.clearTimers(shell);
    this.logRemoteStop(shell, "abort");
    shell.process.close();
  }

  /** Log how long a remote group took to exit after `how` was sent. */
  private logRemoteStop(shell: Shell, how: "abort" | "term"): void {
    const environment = shell.environment?.label;
    const exited = this.exits.get(shell);
    if (environment === undefined || !exited) return;
    const sent = performance.now();
    void exited.finally(() =>
      console.error("remote_shell_stop", {
        shell: shell.id,
        environment,
        how,
        exitMs: Math.round(performance.now() - sent),
      }),
    );
  }

  // TERM the group via /bin/sh's builtin `kill -s TERM -- -pgid` (macOS
  // /bin/kill rejects `--`), then the daemon KILLs it after the grace. pi-env
  // waits 1 s for a KILL's answer, so a KILL survivor is not detected.
  async stop(shell: Shell): Promise<void> {
    const proc = shell.process;
    const exited = this.exits.get(shell);
    if (!proc || !exited) return;
    let ended = false;
    void exited.finally(() => (ended = true));
    if (!shell.completed) this.logRemoteStop(shell, "term");
    if (!shell.completed)
      await (shell.environment?.connection ?? this.connection)
        .request("exec", {
          argv: ["/bin/sh", "-c", 'kill -s TERM -- "-$1"', "sh", `${proc.pid}`],
          cwd: "/",
          env: {},
          inheritEnv: true,
        })
        .catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      exited,
      new Promise((resolve) => {
        timer = setTimeout(resolve, this.cfg.killGraceMs);
      }),
    ]);
    clearTimeout(timer);
    if (!ended) proc.close();
    await exited;
  }

  /** Graceful shutdown: TERM then KILL every live group. */
  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    // Invariant: Close the spawn race synchronously before the first await.
    this.frozen = true;
    for (const shell of this.shells.values())
      modelStep("ShellHandoff", "Freeze", shell.id);
    this.shutdownPromise = this.shutdownImpl();
    return this.shutdownPromise;
  }

  private async shutdownImpl(): Promise<void> {
    for (const shell of this.shells.values()) this.clearTimers(shell);
    await Promise.allSettled([
      this.initialized,
      ...[...this.shells.values()].map((shell) => this.launches.get(shell)),
    ]);
    await Promise.all(
      [...this.shells.values()].map((shell) => this.stop(shell)),
    );
    if (!this.inputs.connection) this.connection.close();
    await this.store?.flush();
    this.disposed = true;
  }
}

/** Project a live Shell onto its persisted record. */
function toRecord(s: Shell, ownerId: string | undefined): ShellRecord {
  const status: RecordStatus =
    s.status === "running"
      ? "running"
      : s.status === "killed"
        ? "killed"
        : s.status === "error"
          ? "failed"
          : "exited";
  return {
    id: s.id,
    ownerId,
    ...(s.environment ? { machine: s.environment.label } : {}),
    pid: s.pid,
    pgid: s.pgid,
    command: s.command,
    mode: s.mode,
    startedAt: s.startedAt,
    endedAt: s.endedAt,
    logPath: s.logPath,
    status,
    exitCode: s.exitCode,
    signal: s.signal,
    completion: s.completion,
    updatedAt: Date.now(),
  };
}

/** Single-line truncation for notice lines (keeps notices compact). */
function truncateForNotice(line: string, maxLineLen: number): string {
  return trimOutput(line, {
    maxLineLen,
    byteBudget: Math.max(64, maxLineLen * 2),
  }).text;
}
