// Detached shell groups with foreground/background/monitor notices. Timer and
// async failures are guarded, logged and fail open without crashing Pi or
// wedging turns. modelStep("ShellHandoff", ...) records each shell's steps of
// specs/tla/shell/ShellHandoff.tla.

import { type ChildProcess, spawn } from "node:child_process";
import { slowSpan } from "../../../observability/slow-span";
import { modelStep } from "../../../utils";
import fs from "node:fs";
import fsPromises, { type FileHandle } from "node:fs/promises";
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
  getBootId,
  ownedGroupHasMembers,
  prepareBootId,
  processGroupExists,
  processGroupSnapshotAsync,
  procStartTime,
  signalGroup,
} from "./process-groups.ts";
import { clampLineLimit, trimOutput } from "./trim.ts";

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
  /** Build shell args from the command string. */
  shellArgs: (command: string) => string[];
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
  byteBudget: 50 * 1024,
  lineLimit: 2000,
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

export interface Shell {
  id: string;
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
  /** Process-identity token captured at spawn (stat field 22 start time). */
  identity: string | undefined;
  // Spawn boot token; refuse kills from a previous generation.
  bootId: string | undefined;
  /** Why a launch failed before spawn, when the error is actionable. */
  launchError?: ShellLaunchError;
  /** Native spawn failure, retained for an actionable tool result. */
  launchErrorMessage?: string;
  /** Whether completion should be pushed to the agent (vs returned inline). */
  notifyOnComplete: boolean;
  /** Max output lines frozen into this shell's completion (clamped 1..2000). */
  lineLimit: number;
  child: ChildProcess | undefined;
  fd: number | undefined;
  // timers / streaming state
  monitorTimer: ReturnType<typeof setTimeout> | undefined;
  ownershipTimer: ReturnType<typeof setInterval> | undefined;
  pendingExit:
    | { code: number | null; signal: NodeJS.Signals | null }
    | undefined;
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
  private readonly descriptors = new WeakMap<
    Shell,
    { handle: FileHandle; close?: Promise<void> }
  >();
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
  private groupPollTimer: ReturnType<typeof setTimeout> | undefined;
  private groupPollEpoch = 0;

  constructor(
    notifier: Notifier,
    cfg: Partial<ShellConfig> = {},
    store?: RegistryStore,
    private readonly inputs: {
      ownerId?: string;
      environment?: () => Record<string, string>;
      /** Background scripts that share the live cap. */
      scripts?: () => number;
    } = {},
  ) {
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

  // Retry missing records or transient /proc identity failures.
  private refreshOwnershipRecord(shell: Shell): void {
    if (
      shell.completed ||
      shell.status !== "running" ||
      this.pendingPersists.has(shell.id)
    )
      return;
    let identityChanged = false;
    if (shell.identity === undefined && shell.pid !== undefined) {
      try {
        const identity = procStartTime(shell.pid);
        if (identity !== undefined) {
          shell.identity = identity;
          identityChanged = true;
        }
      } catch {}
    }
    const heartbeatDue =
      Date.now() - shell.lastOwnershipPersistAt >=
      this.cfg.ownershipHeartbeatMs;
    if (!shell.recordPersisted || identityChanged || heartbeatDue) {
      this.persist(shell);
      modelStep("ShellHandoff", "Snapshot", shell.id);
    }
  }

  // Stop launches without durable ownership rather than let them escape
  // untracked. Guard signals with identity/group snapshots.
  async discardUnowned(shell: Shell): Promise<boolean> {
    shell.notifyOnComplete = false;
    this.clearTimers(shell);
    // Invariant: Before handoff the exact unreaped ChildProcess owns its group
    // even if /proc capture failed; that failure must not orphan it.
    const child = shell.child;
    const pgid = shell.pgid;
    const signalFreshGroup = (sig: NodeJS.Signals) => {
      if (!child || child.pid !== pgid || pgid === undefined || pgid <= 1)
        return;
      try {
        process.kill(-pgid, sig);
      } catch {}
    };
    // Invariant: Kill before awaiting to close teardown races. SIGKILL avoids
    // identity-less leaders exiting during TERM grace while children linger.
    signalFreshGroup("SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, this.cfg.killGraceMs));
    if (processGroupExists(shell)) {
      // Invariant: Retain ownership for exit retries; never claim cleanup while
      // an uninterruptible member survives.
      await this.closeFd(shell);
      return false;
    }
    // Invariant: Mark terminal before removal so late exit callbacks cannot
    // recreate records.
    this.markCompleted(shell);
    shell.status = "killed";
    shell.endedAt ??= Date.now();
    shell.pendingExit = undefined;
    this.clearTimers(shell);
    await this.closeFd(shell);
    await this.removePersist(shell.id);
    this.liveShells.delete(shell.id);
    this.shells.delete(shell.id);
    await this.pruneStore();
    return true;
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
      // Invariant: Exit events can race backgrounding; omit children already
      // reporting exit.
      if (
        shell.child?.exitCode !== null &&
        shell.child?.exitCode !== undefined &&
        !shell.pendingExit
      )
        continue;
      if (!processGroupExists(shell)) continue;
      shells.push({
        id: shell.id,
        command: shell.command,
        status: shell.pendingExit ? "stopping" : "running",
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
  async trimmedOutput(shell: Shell, limit?: number): Promise<string> {
    using _output = this.retainOutput(shell);
    return (
      await trimFile(shell.logPath, {
        byteBudget: this.cfg.byteBudget,
        maxLines: clampLineLimit(
          limit ?? shell.lineLimit ?? this.cfg.lineLimit,
        ),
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
  ): Shell {
    this.totalRuns++;
    // Invariant: Persist the executed hygiene-rewritten command; the caller
    // surfaces commandHygieneNote when patterns are removed.
    const hygiene = rewriteCommand(command);
    command = hygiene.command;
    const id = shortId();
    const logPath = join(this.cfg.logDir, `${slug(command)}-${id}.log`);
    const shell: Shell = {
      id,
      command,
      hygieneDropped: hygiene.dropped,
      mode,
      pid: undefined,
      pgid: undefined,
      startedAt: Date.now(),
      launchSequence: this.totalRuns,
      backgroundedAt: Date.now(),
      endedAt: undefined,
      logPath,
      status: "running",
      exitCode: null,
      signal: null,
      identity: undefined,
      bootId: undefined,
      notifyOnComplete: mode !== "foreground",
      lineLimit: clampLineLimit(lineLimit, this.cfg.lineLimit),
      child: undefined,
      fd: undefined,
      monitorTimer: undefined,
      ownershipTimer: undefined,
      pendingExit: undefined,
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
      env = { ...this.inputs.environment?.() };
      // Invariant: Capture call-scoped arguments before asynchronous log setup.
      args = bashLaunch(
        command,
        env,
        this.environmentFile,
        toolCallId,
        this.cfg.shellArgs,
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
    await prepareBootId();
    if (this.frozen || this.disposed || shell.completed) {
      this.abortShell(shell);
      return;
    }
    try {
      const handle = await fsPromises.open(shell.logPath, "a");
      this.descriptors.set(shell, { handle });
      shell.fd = handle.fd;
    } catch (error) {
      this.failLaunch(shell, error);
      return;
    }
    if (this.frozen || this.disposed || shell.completed) {
      this.abortShell(shell);
      await this.closeFd(shell);
      return;
    }
    let child: ChildProcess;
    try {
      child = slowSpan("shell_spawn", undefined, () =>
        spawn(this.cfg.shell, args, {
          cwd,
          detached: true,
          stdio: ["ignore", shell.fd!, shell.fd!],
          env,
        }),
      );
    } catch (error) {
      await this.closeFd(shell);
      this.failLaunch(shell, error);
      return;
    }
    shell.child = child;
    shell.pid = child.pid;
    shell.pgid = child.pid;
    // Invariant: Capture identity while the leader is alive, then persist it.
    try {
      shell.identity =
        child.pid !== undefined ? procStartTime(child.pid) : undefined;
    } catch {
      shell.identity = undefined;
    }
    shell.bootId = getBootId();
    this.persist(shell);
    modelStep("ShellHandoff", "Spawn", shell.id);
    child.once("error", (err) =>
      this.safe(() => this.onSpawnError(shell, err)),
    );
    child.once("exit", (code, signal) =>
      this.safe(() => this.onExit(shell, code, signal)),
    );

    if (shell.mode === "monitor") {
      this.startOwnershipHeartbeat(shell);
      this.startMonitor(shell);
    } else if (shell.mode === "background") {
      this.startOwnershipHeartbeat(shell);
    }
  }

  private async onSpawnError(shell: Shell, err: unknown): Promise<void> {
    if (shell.completed) return;
    shell.status = "error";
    await this.closeFd(shell);
    if (shell.completed) return;
    shell.launchError = "spawn";
    shell.launchErrorMessage = err instanceof Error ? err.message : String(err);
    this.markCompleted(shell);
    shell.endedAt = Date.now();
    this.clearTimers(shell);
    this.liveShells.delete(shell.id);
    this.reportError(err);
    if (shell.notifyOnComplete) {
      const message = `Shell \`${shell.id}\` failed to start: ${shell.launchErrorMessage}`;
      const completion = await this.queueCompletion(shell, message);
      this.notify(message, completion);
    } else {
      await this.persist(shell);
    }
    this.evict();
  }

  // Authoritative ChildProcess exit path, not PID polling vulnerable to reuse.
  // completed makes all exit/kill races terminate exactly once.
  private onExit(
    shell: Shell,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (shell.completed) return;
    shell.pendingExit = { code, signal };
    this.closeFd(shell);
    // Invariant: No-descendant exit is O(1); surviving groups use a shared
    // async identity scan, never per-shell /proc traversal.
    if (!processGroupExists(shell)) this.safe(() => this.finishExit(shell));
    else this.startGroupPoll();
  }

  private startGroupPoll(): void {
    if (this.groupPollTimer) return;
    const epoch = this.groupPollEpoch;
    const timer = setTimeout(() => {
      if (this.groupPollTimer === timer) this.groupPollTimer = undefined;
      void processGroupSnapshotAsync().then((groups) =>
        this.safe(() => {
          if (epoch !== this.groupPollEpoch) return;
          for (const shell of this.shells.values()) {
            if (shell.pendingExit && !ownedGroupHasMembers(shell, groups))
              this.safe(() => this.finishExit(shell));
          }
          if ([...this.shells.values()].some((shell) => shell.pendingExit))
            this.startGroupPoll();
        }),
      );
    }, 50);
    timer.unref?.();
    this.groupPollTimer = timer;
  }

  private async finishExit(shell: Shell): Promise<void> {
    if (shell.completed) return;
    await this.closeFd(shell);
    if (shell.completed) return;
    const { code, signal } = shell.pendingExit ?? {
      code: shell.exitCode,
      signal: shell.signal,
    };
    this.markCompleted(shell);
    shell.endedAt = Date.now();
    shell.exitCode = code;
    shell.signal = signal;
    if (shell.status === "running") shell.status = signal ? "killed" : "exited";
    this.clearTimers(shell);
    shell.pendingExit = undefined;
    this.liveShells.delete(shell.id);

    // The exit pin ends as Release, after notifying or storing the record.
    using _output = this.retainOutput(shell, true);
    modelStep("ShellHandoff", "Exit", shell.id);
    if (shell.mode === "monitor") {
      await this.monitorFlushes.get(shell);
      await this.flushMonitor(shell);
    }

    if (shell.notifyOnComplete) {
      const out = await this.trimmedOutput(shell);
      const message = formatShellCompletion(shell, out);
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

  // Wait for log preparation and Node's spawn or failure confirmation.
  async waitForLaunch(shell: Shell, signal?: AbortSignal): Promise<void> {
    const abort = () => this.abortShell(shell);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    try {
      await this.launches.get(shell);
      const child = shell.child;
      if (shell.status !== "running" || shell.pid !== undefined || !child)
        return;
      await new Promise<void>((resolve) => {
        const settled = () => {
          child.off("spawn", settled);
          child.off("error", settled);
          resolve();
        };
        child.once("spawn", settled);
        child.once("error", settled);
      });
    } finally {
      if (shell.status === "error") await this.closeFd(shell);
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
    if (shell.completed || shell.status !== "running" || !shell.child) {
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

  private stopGroupPoll(): void {
    this.groupPollEpoch++;
    if (this.groupPollTimer) clearTimeout(this.groupPollTimer);
    this.groupPollTimer = undefined;
  }

  private closeFd(shell: Shell): Promise<void> {
    const descriptor = this.descriptors.get(shell);
    if (!descriptor) return Promise.resolve();
    shell.fd = undefined;
    return (descriptor.close ??= descriptor.handle.close().catch(() => {}));
  }

  /** Cancel pending launches; abort only foreground processes. */
  abortShell(shell: Shell): void {
    if (!shell.child) {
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
    signalGroup(shell, "SIGKILL");
  }

  /** Graceful shutdown: SIGTERM then SIGKILL every live group. */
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
    const ownedGroups = await processGroupSnapshotAsync({ verified: true });
    const live = [...this.shells.values()].filter(
      (s) =>
        !s.completed &&
        s.status === "running" &&
        (!s.pendingExit || ownedGroupHasMembers(s, ownedGroups)),
    );
    for (const s of live) signalGroup(s, "SIGTERM");
    const deadline = performance.now() + this.cfg.killGraceMs;
    // Invariant: Only group absence ends grace early, never leader exit or an
    // unreadable process table. The timer keeps escalation alive for survivors.
    while (live.some(processGroupExists)) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await new Promise((r) => setTimeout(r, Math.min(50, remaining)));
    }
    for (const s of live) signalGroup(s, "SIGKILL");
    const closes = [...this.shells.values()].map((shell) =>
      this.closeFd(shell),
    );
    for (const shell of this.shells.values()) this.clearTimers(shell);
    this.stopGroupPoll();
    await Promise.allSettled([
      this.initialized,
      ...[...this.shells.values()].map((shell) => this.launches.get(shell)),
    ]);
    await Promise.all([
      ...closes,
      ...[...this.shells.values()].map((shell) => this.closeFd(shell)),
    ]);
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
    identity: s.identity,
    bootId: s.bootId,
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
