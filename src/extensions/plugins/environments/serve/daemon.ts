// One pi-env daemon that `serve` owns for one agent of one server: its stdin
// is a pipe from `serve`, so it outlives tunnel drops and server restarts.
// It sees only ids `serve` assigns, so attachments' ids never collide; an
// earlier attachment's replies are dropped, its commands killed (codes kept).
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { localDaemon } from "@earendil-works/pi-env";
import { ByteQueue, HEARTBEAT_MS } from "../index";
import {
  CANCEL,
  ERROR,
  EVENT,
  parsePiEnvFrame,
  PING,
  piEnvFrame,
  REQUEST,
  RESULT,
  withId,
} from "../index";

const STOP_GRACE_MS = 5000;
const COMMAND_OPS = new Set(["exec", "process", "pty"]);

export interface CommandRecord {
  agent: string;
  op: string;
  command: string;
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  error: string | null;
  /** The process's pid (its group's id) once it started. */
  pid?: number;
}

interface InFlight {
  attachment: number;
  clientId: number;
  record?: CommandRecord;
}

interface DaemonOptions {
  agent: string;
  cwd: string;
  env: Record<string, string>;
  now: () => number;
  onCommand: (record: CommandRecord) => void;
  onExit: () => void;
}

export class AgentDaemon {
  #child: ChildProcessByStdio<Writable, Readable, Readable>;
  #token = randomBytes(16).toString("hex");
  #queue = new ByteQueue();
  #synced = false;
  #nextId = 1;
  #inFlight = new Map<number, InFlight>();
  #byClient = new Map<string, number>();
  #attachment = 0;
  #sink: ((frame: Uint8Array) => void) | null = null;
  #ping: ReturnType<typeof setInterval>;
  #options: DaemonOptions;
  exited = false;
  #exit: Promise<void>;

  constructor(options: DaemonOptions) {
    this.#options = options;
    this.#child = spawn(localDaemon(), ["serve", "--token", this.#token], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#child.stdin.on("error", () => {});
    this.#child.stderr.resume();
    this.#child.stdout.on("data", (chunk: Uint8Array) => this.#onData(chunk));
    this.#exit = new Promise((resolve) => {
      const exited = () => {
        if (this.exited) return;
        this.exited = true;
        clearInterval(this.#ping);
        for (const entry of this.#inFlight.values())
          if (entry.record !== undefined && entry.record.endedAt === null) {
            entry.record.endedAt = options.now();
            entry.record.error = "daemon exited";
            options.onCommand(entry.record);
          }
        this.#inFlight.clear();
        options.onExit();
        resolve();
      };
      // Paused stdout may never close even after the process exits.
      this.#child.once("exit", exited);
      this.#child.on("error", () => {
        console.warn("[serve] pi-env process failed");
        if (this.#child.pid === undefined) exited();
      });
    });
    this.#ping = setInterval(
      () => this.#write(piEnvFrame(PING, 0, {})),
      HEARTBEAT_MS,
    );
  }

  get pid(): number | undefined {
    return this.#child.pid;
  }

  /** Route the daemon's replies to a new channel; earlier ones get nothing more.
   * Their commands still running are killed: no client can cancel them now,
   * and the client already reported them lost. */
  attach(sink: (frame: Uint8Array) => void): void {
    for (const [id, entry] of this.#inFlight)
      if (entry.record !== undefined) this.#write(piEnvFrame(CANCEL, id, {}));
    this.#attachment++;
    this.#sink = sink;
    this.#byClient.clear();
  }

  detach(): void {
    this.#attachment++;
    this.#sink = null;
    this.#byClient.clear();
  }

  /** Stop or go on reading the daemon's replies; its commands' output waits. */
  hold(held: boolean): void {
    if (held) this.#child.stdout.pause();
    else this.#child.stdout.resume();
  }

  /** A pi-env frame from the attached client. */
  write(bytes: Uint8Array): void {
    const frame = parsePiEnvFrame(bytes);
    if (frame.type === REQUEST) {
      const id = this.#nextId++;
      const entry: InFlight = {
        attachment: this.#attachment,
        clientId: frame.id,
      };
      const op = String(frame.json.op);
      if (COMMAND_OPS.has(op)) {
        const command = frame.json.command ?? frame.json.argv ?? [];
        entry.record = {
          agent: this.#options.agent,
          op,
          command: Array.isArray(command) ? command.join(" ") : String(command),
          startedAt: this.#options.now(),
          endedAt: null,
          exitCode: null,
          error: null,
        };
        this.#options.onCommand(entry.record);
      }
      this.#inFlight.set(id, entry);
      this.#byClient.set(String(frame.id), id);
      this.#write(withId(bytes, id));
    } else if (frame.type === CANCEL) {
      const id = this.#byClient.get(String(frame.id));
      if (id !== undefined) this.#write(withId(bytes, id));
    }
  }

  /** TERM, then KILL after a grace period; resolves once the daemon exited. */
  async stop(): Promise<void> {
    if (!this.exited) {
      this.#child.kill("SIGTERM");
      const timer = setTimeout(
        () => this.#child.kill("SIGKILL"),
        STOP_GRACE_MS,
      );
      await this.#exit;
      clearTimeout(timer);
    }
  }

  #write(bytes: Uint8Array): void {
    if (!this.exited && this.#child.stdin.writable) {
      try {
        this.#child.stdin.write(bytes);
      } catch {
        console.warn("[serve] pi-env write failed");
        this.#child.stdin.destroy();
      }
    }
  }

  #onData(chunk: Uint8Array): void {
    this.#queue.push(chunk);
    if (!this.#synced) {
      const marker = `PI-ENV ${this.#token}\n`;
      const text = new TextDecoder("latin1").decode(
        this.#queue.peek(this.#queue.length),
      );
      const at = text.indexOf(marker);
      if (at === -1) return;
      this.#queue.take(at + marker.length);
      this.#synced = true;
    }
    while (this.#queue.length >= 4) {
      const length = new DataView(this.#queue.peek(4).slice().buffer).getUint32(
        0,
      );
      if (this.#queue.length < 4 + length) return;
      this.#onFrame(this.#queue.take(4 + length));
    }
  }

  #onFrame(bytes: Uint8Array): void {
    const type = bytes[4];
    if (type !== RESULT && type !== ERROR && type !== EVENT) return;
    const id = new DataView(bytes.buffer, bytes.byteOffset).getUint32(5);
    const entry = this.#inFlight.get(id);
    if (entry === undefined) return;
    if (type === EVENT && entry.record !== undefined) {
      const { json } = parsePiEnvFrame(bytes);
      if (json.kind === "started" && Number.isInteger(json.pid))
        entry.record.pid = Number(json.pid);
    }
    if (type !== EVENT) {
      this.#inFlight.delete(id);
      if (entry.attachment === this.#attachment)
        this.#byClient.delete(String(entry.clientId));
      if (entry.record !== undefined) {
        const { json } = parsePiEnvFrame(bytes);
        entry.record.endedAt = this.#options.now();
        if (typeof json.exitCode === "number")
          entry.record.exitCode = json.exitCode;
        if (type === ERROR) entry.record.error = String(json.code ?? "unknown");
        this.#options.onCommand(entry.record);
      }
    }
    if (entry.attachment === this.#attachment)
      this.#sink?.(withId(bytes, entry.clientId));
  }
}
