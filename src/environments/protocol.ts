// The tunnel's wire format: binary frames `u8 kind | u32 seq | u32 ack |
// u32 channel | body`. `seq` numbers each direction from 1 (0: unnumbered);
// `ack` is the highest seq received. Both ends resend unacknowledged frames
// after a redial (README, "Frames and resume").
import { API_MAJOR } from "../shared/api_v1_schema";

/** The API revision that added the environment routes. */
const ENVIRONMENT_API_REVISION = 10;
/** The pi-env wire protocol both ends speak. */
export const PI_ENV_PROTOCOL = 1;
export const TUNNEL_PATH = "/api/v1/environment/tunnel";
export const HELLO_PATH = "/api/v1/environment/hello";
// Compatibility: routes before revision 13; serve answers both, clients fall back on 404.
export const LEGACY_PATHS: Readonly<Record<string, string>> = {
  [TUNNEL_PATH]: "/api/v1/machine/tunnel",
  [HELLO_PATH]: "/api/v1/machine/hello",
};
/** Unacknowledged bytes one end keeps per server before it drops its channels. */
const RESEND_LIMIT = 8 * 1024 * 1024;
export const HEARTBEAT_MS = 5000;
export const SILENCE_MS = 30_000;
/** Largest tunnel message: a full pi-env frame plus headers. */
export const MAX_MESSAGE = 16 * 1024 * 1024 + 64 * 1024;
/** Largest body of an agent's call back up the tunnel, each way. */
export const MAX_HTTP_BODY = 4 * 1024 * 1024;

export enum Kind {
  /** One pi-env frame on an agent channel. */
  data = 1,
  /** Down: attach `channel` to an agent's daemon. Up: none. */
  open = 2,
  /** Down: stop the agent's daemon. Up: the daemon exited. */
  close = 3,
  /** Up: an agent's HTTP call; the channel is the call id. */
  httpRequest = 4,
  /** Down: the answer to an HTTP call, on its channel. */
  httpResponse = 5,
  /** Down: a control request; up: its answer, on the same channel. */
  control = 6,
  /** Both: liveness and acknowledgement only. Unnumbered. */
  ping = 7,
  /** Up, first frame of each tunnel: versions and whether it resumed. */
  welcome = 8,
}

export interface TunnelFrame {
  kind: number;
  seq: number;
  ack: number;
  channel: number;
  body: Uint8Array;
}

export interface Welcome {
  api: { major: number; revision: number };
  piEnv: { protocol: number };
  release: string;
  /** The environment's Bun and Recurse folder, where hooks run. */
  install?: { bun: string; root: string };
  /** This server's agent folders there, each named by its agent id. */
  agents?: string;
  /** This server's data folder there: memories when it is home, and worktrees. */
  data?: string;
  /** False when the environment had no state for this client's session. */
  resumed: boolean;
  /** The highest seq the environment has received from this session. */
  received: number;
  /** This tunnel's id; a sweep request from an earlier tunnel is refused. */
  link?: string;
}

export function environmentVersion(release: string) {
  return {
    api: { major: API_MAJOR, revision: ENVIRONMENT_API_REVISION },
    piEnv: { protocol: PI_ENV_PROTOCOL },
    release,
  };
}

/** Why the client won't use an environment, or null when its versions fit. */
export function incompatibility(welcome: Welcome): string | null {
  if (welcome.api?.major !== API_MAJOR)
    return `API ${welcome.api?.major} is not ${API_MAJOR}`;
  if (!(welcome.api.revision >= ENVIRONMENT_API_REVISION))
    return `API revision ${welcome.api.revision} is older than ${ENVIRONMENT_API_REVISION}`;
  if (welcome.piEnv?.protocol !== PI_ENV_PROTOCOL)
    return `pi-env protocol ${welcome.piEnv?.protocol} is not ${PI_ENV_PROTOCOL}`;
  return null;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function dataView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function encodeFrame(frame: TunnelFrame): Uint8Array {
  const out = new Uint8Array(13 + frame.body.length);
  const view = dataView(out);
  view.setUint8(0, frame.kind);
  view.setUint32(1, frame.seq);
  view.setUint32(5, frame.ack);
  view.setUint32(9, frame.channel);
  out.set(frame.body, 13);
  return out;
}

export function decodeFrame(data: Uint8Array): TunnelFrame | null {
  if (data.length < 13) return null;
  const view = dataView(data);
  return {
    kind: view.getUint8(0),
    seq: view.getUint32(1),
    ack: view.getUint32(5),
    channel: view.getUint32(9),
    body: data.slice(13),
  };
}

/** A JSON header followed by raw bytes: u32 jsonLength | json | payload. */
export function packJson(
  json: unknown,
  payload: Uint8Array = new Uint8Array(0),
): Uint8Array {
  const text = encoder.encode(JSON.stringify(json));
  const out = new Uint8Array(4 + text.length + payload.length);
  dataView(out).setUint32(0, text.length);
  out.set(text, 4);
  out.set(payload, 4 + text.length);
  return out;
}

export function unpackJson(body: Uint8Array): {
  json: Record<string, unknown>;
  payload: Uint8Array<ArrayBuffer>;
} {
  const length = dataView(body).getUint32(0);
  const json = JSON.parse(decoder.decode(body.subarray(4, 4 + length)));
  if (typeof json !== "object" || json === null || Array.isArray(json))
    throw new Error("tunnel JSON is not an object");
  return { json, payload: body.slice(4 + length) };
}

/**
 * One direction's numbering and resend buffer: frames stay until acknowledged,
 * a redial resends `pending`; past `RESEND_LIMIT` while disconnected, the owner resets.
 */
export class ResendBuffer {
  #next = 1;
  #kept: { seq: number; bytes: number; frame: TunnelFrame }[] = [];
  #bytes = 0;
  received = 0;

  number(kind: number, channel: number, body: Uint8Array): TunnelFrame {
    const frame = { kind, seq: this.#next++, ack: 0, channel, body };
    this.#kept.push({ seq: frame.seq, bytes: body.length + 13, frame });
    this.#bytes += body.length + 13;
    return frame;
  }

  get overflowing(): boolean {
    return this.#bytes > RESEND_LIMIT;
  }

  acknowledge(ack: number): void {
    while (this.#kept.length > 0 && this.#kept[0]!.seq <= ack) {
      this.#bytes -= this.#kept.shift()!.bytes;
    }
  }

  /** Frames the other end has not received, oldest first. */
  pending(after: number): TunnelFrame[] {
    this.acknowledge(after);
    return this.#kept.map((entry) => entry.frame);
  }

  /** Classify a received seq: the next one, a resent duplicate, or a gap. */
  accept(seq: number): "next" | "duplicate" | "gap" {
    if (seq <= this.received) return "duplicate";
    if (seq !== this.received + 1) return "gap";
    this.received = seq;
    return "next";
  }
}
