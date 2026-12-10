// A pi-env connection over one tunnel channel, usable by RemoteExecutionEnv.
// A session is one attachment to the agent's daemon; a reset or daemon exit
// fails pending requests as lost. `close` cancels its pending requests and
// detaches, so the environment keeps the daemon; `stop` ends it (README).
import {
  RemoteError,
  type Connection,
  type RemoteInfo,
  type Reply,
  type RequestOptions,
} from "@earendil-works/pi-env";
import {
  CANCEL,
  ERROR,
  EVENT,
  piEnvFrame,
  REQUEST,
  RESULT,
  type PiEnvFrame,
} from "./pi_env_frames";
import { PI_ENV_PROTOCOL } from "./protocol";

const ABORT_GRACE_MS = 1000;

type EnvironmentConnection = Pick<
  Connection,
  "info" | "session" | "request" | "close" | "kill"
>;

/** pi-env's class has private fields; this is the one place the shape is trusted. */
export function asConnection(connection: EnvironmentConnection): Connection {
  return connection as Connection;
}

export interface ChannelTransport {
  /** Attach a channel to the agent's daemon and return its number. */
  open(connection: TunnelConnection): number;
  send(channel: number, frame: Uint8Array): void;
  detach(channel: number): void;
  stop(channel: number): void;
}

function lost(message: string): RemoteError {
  return new RemoteError({ code: "unknown", message, lost: true });
}

interface Pending {
  resolve: (reply: Reply) => void;
  reject: (error: Error) => void;
  onEvent?: RequestOptions["onEvent"];
}

export class TunnelConnection implements EnvironmentConnection {
  #pending = new Map<number, Pending>();
  #nextId = 1;
  #session = 0;
  #channel: number | null = null;
  #info: Promise<RemoteInfo> | null = null;
  #closed = false;

  constructor(
    readonly agent: string,
    readonly token: string | undefined,
    readonly transport: ChannelTransport,
  ) {}

  async info(signal?: AbortSignal): Promise<RemoteInfo> {
    this.#attach();
    const info = this.#info!;
    if (signal === undefined) return info;
    return await Promise.race([
      info,
      new Promise<never>((_, reject) => {
        if (signal.aborted)
          reject(new RemoteError({ code: "aborted", message: "aborted" }));
        signal.addEventListener("abort", () =>
          reject(new RemoteError({ code: "aborted", message: "aborted" })),
        );
      }),
    ]);
  }

  async session(): Promise<number> {
    await this.info();
    return this.#session;
  }

  async request(
    op: string,
    json: Record<string, unknown>,
    options: RequestOptions = {},
  ): Promise<Reply> {
    if (options.session !== undefined && options.session !== this.#session)
      throw lost("pi-env connection lost");
    if (options.session === undefined) await this.info(options.signal);
    if (options.session !== undefined && this.#channel === null)
      throw lost("pi-env connection lost");
    return await this.#send(op, json, options);
  }

  kill(id: number, session: number): void {
    if (session === this.#session && this.#channel !== null)
      this.transport.send(
        this.#channel,
        piEnvFrame(CANCEL, id, { mode: "kill" }),
      );
  }

  close(): Promise<void> {
    this.#closed = true;
    // Pending requests fail as lost below, so stop what they started first.
    if (this.#channel !== null)
      for (const id of this.#pending.keys())
        this.transport.send(this.#channel, piEnvFrame(CANCEL, id, {}));
    this.lose("Connection closed");
    if (this.#channel !== null) this.transport.detach(this.#channel);
    this.#channel = null;
    return Promise.resolve();
  }

  /** Stop the daemon on the environment; it kills everything it started. */
  stop(): void {
    if (this.#channel !== null) this.transport.stop(this.#channel);
    this.#channel = null;
    void this.close();
  }

  /** The tunnel lost this channel: fail what is pending; attach again on the next request. */
  lose(message: string): void {
    this.#channel = null;
    this.#info = null;
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const request of pending) request.reject(lost(message));
  }

  /** A pi-env frame from the daemon. */
  receive(frame: PiEnvFrame): void {
    const pending = this.#pending.get(frame.id);
    if (pending === undefined) return;
    if (frame.type === EVENT) {
      pending.onEvent?.(frame.json, frame.payload);
      return;
    }
    if (frame.type !== RESULT && frame.type !== ERROR) return;
    this.#pending.delete(frame.id);
    if (frame.type === RESULT)
      pending.resolve({
        json: frame.json,
        payload: frame.payload,
        session: this.#session,
      });
    else pending.reject(new RemoteError(frame.json));
  }

  #attach(): void {
    if (this.#closed)
      throw new RemoteError({ code: "unknown", message: "Connection closed" });
    if (this.#channel !== null && this.#info !== null) return;
    this.#channel = this.transport.open(this);
    this.#session++;
    const info = this.#send("hello", { protocol: PI_ENV_PROTOCOL }, {}).then(
      ({ json }) => {
        if (json.protocol !== PI_ENV_PROTOCOL)
          throw lost(`Unsupported protocol ${String(json.protocol)}`);
        return json as unknown as RemoteInfo;
      },
    );
    info.catch(() => {
      if (this.#info === info) this.#info = null;
    });
    this.#info = info;
  }

  #send(
    op: string,
    json: Record<string, unknown>,
    options: RequestOptions,
  ): Promise<Reply> {
    const channel = this.#channel;
    if (channel === null) return Promise.reject(lost("pi-env connection lost"));
    const id = this.#nextId++;
    return new Promise<Reply>((resolve, reject) => {
      let grace: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        this.transport.send(channel, piEnvFrame(CANCEL, id, {}));
        grace = setTimeout(() => {
          if (this.#pending.get(id) !== pending) return;
          this.#pending.delete(id);
          pending.reject(
            new RemoteError({ code: "aborted", message: "aborted" }),
          );
        }, ABORT_GRACE_MS);
      };
      const done = () => {
        clearTimeout(grace);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const pending: Pending = {
        resolve: (reply) => {
          done();
          resolve(reply);
        },
        reject: (error) => {
          done();
          reject(error);
        },
        ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      };
      this.#pending.set(id, pending);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      options.onStart?.(id, this.#session);
      this.transport.send(
        channel,
        piEnvFrame(REQUEST, id, { ...json, op }, options.payload),
      );
      if (options.signal?.aborted) onAbort();
    });
  }
}
