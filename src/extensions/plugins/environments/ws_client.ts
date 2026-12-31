// The server's WebSocket client for environment tunnels. Bun's WebSocket can't pin
// a certificate, so this speaks RFC 6455 over a node:tls socket whose
// certificate is checked before any byte, including the token, is written.
// Plain `ws://` is allowed only to loopback addresses.
import { createHash, randomBytes } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { ByteQueue } from "./byte_queue";
import { LEGACY_PATHS, MAX_MESSAGE } from "./protocol";

export class DialError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly permanent: boolean,
  ) {
    super(message);
  }
}

/** `dial(path)`, then the route's name before the rename when that's 404. */
export async function orLegacyPath<T>(
  path: string,
  dial: (path: string) => Promise<T>,
): Promise<T> {
  try {
    return await dial(path);
  } catch (error) {
    const legacy = LEGACY_PATHS[path];
    if (!(error instanceof DialError && error.status === 404) || !legacy)
      throw error;
    return await dial(legacy);
  }
}

export interface EnvironmentAddress {
  protocol: "http:" | "https:";
  hostname: string;
  /** `host:port` as the Host header carries it. */
  host: string;
  port: number;
  /** Uppercase hex SHA-256 of the pinned certificate, without colons. */
  fingerprint: string | null;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** Parse `https://host:port#sha256=HEX` (or `http://` on loopback). */
export function parseAddress(address: string): EnvironmentAddress {
  const url = new URL(address);
  const pin = /^#sha256=([0-9A-Fa-f:]+)$/u.exec(url.hash);
  const fingerprint = pin ? pin[1]!.replaceAll(":", "").toUpperCase() : null;
  if (url.protocol === "http:" && !LOOPBACK.has(url.hostname))
    throw new Error(
      "An environment address must use https unless it is loopback",
    );
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error("An environment address must start with https://");
  return {
    protocol: url.protocol as "http:" | "https:",
    hostname: url.hostname.replace(/^\[|\]$/gu, ""),
    host: url.host,
    port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
    fingerprint,
  };
}

export interface WebSocketLink {
  send(data: Uint8Array): void;
  close(): void;
}

interface WebSocketHandlers {
  onMessage: (data: Uint8Array) => void;
  onClose: () => void;
}

/** How long a dial or probe may take before its socket is destroyed. */
const DIAL_DEADLINE_MS = 15_000;

/** `work` with a deadline: when it passes, the socket `work` tracked is
 * destroyed and the result is a retryable DialError. */
async function withDeadline<T>(
  ms: number,
  host: string,
  work: (track: (socket: net.Socket) => void) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  let socket: net.Socket | undefined;
  const abort = () => socket?.destroy(new Error("Environment disconnected"));
  signal?.addEventListener("abort", abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const running = work((tracked) => (socket = tracked));
  running.catch(() => {});
  try {
    return await Promise.race([
      running,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          socket?.destroy();
          reject(
            new DialError(
              `${host} did not answer within ${ms / 1000} s`,
              0,
              false,
            ),
          );
        }, ms);
      }),
    ]);
  } finally {
    signal?.removeEventListener("abort", abort);
    clearTimeout(timer);
  }
}

function connectSocket(
  address: EnvironmentAddress,
  track: (socket: net.Socket) => void,
): Promise<net.Socket> {
  const { fingerprint, port, hostname: host } = address;
  return new Promise((resolve, reject) => {
    if (address.protocol === "http:") {
      const socket = net.connect({ host, port }, () => resolve(socket));
      track(socket);
      socket.on("error", (error) => {
        socket.destroy();
        reject(new DialError(error.message, 0, false));
      });
      return;
    }
    const socket = tls.connect(
      {
        host,
        port,
        servername: net.isIP(host) ? undefined : host,
        rejectUnauthorized: fingerprint === null,
      },
      () => {
        if (fingerprint !== null) {
          const seen = socket.getPeerCertificate()?.fingerprint256 ?? "";
          if (seen.replaceAll(":", "").toUpperCase() !== fingerprint) {
            socket.destroy();
            reject(new DialError(`${host}'s certificate changed`, 0, true));
            return;
          }
        }
        resolve(socket);
      },
    );
    track(socket);
    socket.on("error", (error) => {
      socket.destroy();
      reject(new DialError(error.message, 0, false));
    });
  });
}

/**
 * The environment's `hello` and certificate fingerprint, before it is added. An
 * unpinned untrusted certificate is refused with its fingerprint to confirm.
 */
export function probeEnvironment(
  address: EnvironmentAddress,
  path: string,
  deadlineMs = DIAL_DEADLINE_MS,
  signal?: AbortSignal,
): Promise<{ fingerprint: string | null; hello: Record<string, unknown> }> {
  return withDeadline(
    deadlineMs,
    address.hostname,
    (track) => probe(address, path, track),
    signal,
  );
}

async function probe(
  address: EnvironmentAddress,
  path: string,
  track: (socket: net.Socket) => void,
): Promise<{ fingerprint: string | null; hello: Record<string, unknown> }> {
  const { port, hostname: host } = address;
  let fingerprint: string | null = null;
  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const fail = (error: Error, permanent = false) => {
      socket.destroy();
      reject(new DialError(error.message, 0, permanent));
    };
    const socket: net.Socket =
      address.protocol === "http:"
        ? net.connect({ host, port }, () => resolve(socket))
        : tls.connect(
            {
              host,
              port,
              servername: net.isIP(host) ? undefined : host,
              rejectUnauthorized: false,
            },
            () => {
              const peer = socket as tls.TLSSocket;
              fingerprint = (peer.getPeerCertificate()?.fingerprint256 ?? "")
                .replaceAll(":", "")
                .toUpperCase();
              if (address.fingerprint !== null) {
                if (fingerprint !== address.fingerprint)
                  return fail(new Error(`${host}'s certificate changed`), true);
              } else if (!peer.authorized)
                return fail(
                  new Error(
                    `${host}'s certificate is not trusted; to trust it, add #sha256=${fingerprint} to the address`,
                  ),
                  true,
                );
              resolve(socket);
            },
          );
    track(socket);
    socket.on("error", fail);
  });
  const queue = new ByteQueue();
  const text = await new Promise<string>((resolve, reject) => {
    socket.on("data", (chunk: Uint8Array) => {
      queue.push(chunk);
      if (queue.length > MAX_HEAD) socket.destroy();
    });
    socket.once("close", () =>
      resolve(new TextDecoder().decode(queue.peek(queue.length))),
    );
    socket.once("error", reject);
    socket.write(
      `GET ${path} HTTP/1.1\r\nHost: ${address.host}\r\nConnection: close\r\n\r\n`,
    );
  });
  const status = Number(/^HTTP\/1\.1 (\d{3})/u.exec(text)?.[1] ?? 0);
  const body = text.slice(text.indexOf("\r\n\r\n") + 4);
  let hello: unknown;
  try {
    hello = JSON.parse(body);
  } catch {}
  if (status !== 200 || !hello || typeof hello !== "object")
    throw new DialError(
      `${host} did not answer as a Recurse environment (HTTP ${status})`,
      status,
      status !== 0 && status < 500,
    );
  return { fingerprint, hello: hello as Record<string, unknown> };
}

function joined(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const MAX_HEAD = 64 * 1024;
const latin1 = new TextDecoder("latin1");

function wsFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const mask = new Uint8Array(randomBytes(4));
  const length = payload.length;
  const head = length < 126 ? 2 : length < 65536 ? 4 : 10;
  const out = new Uint8Array(head + 4 + length);
  const view = new DataView(out.buffer);
  out[0] = 0x80 | opcode;
  if (length < 126) out[1] = 0x80 | length;
  else if (length < 65536) {
    out[1] = 0x80 | 126;
    view.setUint16(2, length);
  } else {
    out[1] = 0x80 | 127;
    view.setBigUint64(2, BigInt(length));
  }
  out.set(mask, head);
  for (let i = 0; i < length; i++)
    out[head + 4 + i] = payload[i]! ^ mask[i & 3]!;
  return out;
}

/** Open a WebSocket at `path` on the environment, sending `headers` after the
 * TLS check; a dial still unanswered after `deadlineMs` fails, retryable. */
export function dialWebSocket(
  address: EnvironmentAddress,
  path: string,
  headers: Record<string, string>,
  handlers: WebSocketHandlers,
  deadlineMs = DIAL_DEADLINE_MS,
  signal?: AbortSignal,
): Promise<WebSocketLink> {
  return withDeadline(
    deadlineMs,
    address.hostname,
    (track) => dial(address, path, headers, handlers, track),
    signal,
  );
}

async function dial(
  address: EnvironmentAddress,
  path: string,
  headers: Record<string, string>,
  handlers: WebSocketHandlers,
  track: (socket: net.Socket) => void,
): Promise<WebSocketLink> {
  const socket = await connectSocket(address, track);
  const key = randomBytes(16).toString("base64");
  const lines = [
    `GET ${path} HTTP/1.1`,
    `Host: ${address.host}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${key}`,
    "Sec-WebSocket-Version: 13",
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
  ];
  socket.write(`${lines.join("\r\n")}\r\n\r\n`);
  const queue = new ByteQueue();
  const head = await new Promise<string>((resolve, reject) => {
    const onData = (chunk: Uint8Array) => {
      queue.push(chunk);
      // The chunk that ends the head may also carry any amount of frames.
      const seen = queue.peek(Math.min(queue.length, MAX_HEAD));
      const end = latin1.decode(seen).indexOf("\r\n\r\n");
      if (end === -1) {
        if (queue.length > MAX_HEAD) socket.destroy();
        return;
      }
      const text = latin1.decode(queue.take(end + 4)).trimEnd();
      const status = Number(/^HTTP\/1\.1 (\d{3})/u.exec(text)?.[1] ?? 0);
      socket.off("data", onData);
      if (status === 101) {
        resolve(text);
        return;
      }
      const permanent = status === 401 || status === 403;
      socket.removeAllListeners("close");
      socket.once("close", () => {
        const body = new TextDecoder().decode(queue.peek(queue.length)).trim();
        let detail = body;
        try {
          detail = String(
            (JSON.parse(body) as { detail?: unknown }).detail ?? body,
          );
        } catch {}
        reject(new DialError(detail || `HTTP ${status}`, status, permanent));
      });
      socket.on("data", (more: Uint8Array) => {
        if (queue.length < MAX_HEAD) queue.push(more);
      });
      socket.end();
    };
    socket.on("data", onData);
    socket.once("close", () =>
      reject(new DialError("connection closed during upgrade", 0, false)),
    );
  });
  const accept = createHash("sha1")
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  if (
    !head
      .toLowerCase()
      .includes(`sec-websocket-accept: ${accept.toLowerCase()}`)
  ) {
    socket.destroy();
    throw new DialError("bad WebSocket handshake", 0, false);
  }
  const link: WebSocketLink = {
    send: (data) => {
      if (!socket.destroyed) socket.write(wsFrame(2, data));
    },
    close: () => socket.destroy(),
  };
  let parts: Uint8Array[] = [];
  let partsSize = 0;
  const parse = () => {
    for (;;) {
      if (queue.length < 2) return;
      const top = queue.peek(Math.min(queue.length, 10)).slice();
      const view = new DataView(top.buffer);
      const fin = (top[0]! & 0x80) !== 0;
      const opcode = top[0]! & 0x0f;
      let length = top[1]! & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (top.length < 4) return;
        length = view.getUint16(2);
        offset = 4;
      } else if (length === 127) {
        if (top.length < 10) return;
        length = Number(view.getBigUint64(2));
        offset = 10;
      }
      if ((top[1]! & 0x80) !== 0 || length > MAX_MESSAGE) {
        socket.destroy();
        return;
      }
      if (queue.length < offset + length) return;
      const payload = queue.take(offset + length).subarray(offset);
      if (opcode === 8) {
        socket.destroy();
        return;
      }
      if (opcode === 9) socket.write(wsFrame(10, payload));
      if (opcode <= 2) {
        parts.push(payload);
        partsSize += payload.length;
        if (partsSize > MAX_MESSAGE) {
          socket.destroy();
          return;
        }
        if (fin) {
          const message = parts.length === 1 ? parts[0]! : joined(parts);
          parts = [];
          partsSize = 0;
          handlers.onMessage(message);
        }
      }
    }
  };
  socket.removeAllListeners("close");
  const receive = (chunk?: Uint8Array) => {
    try {
      if (chunk) queue.push(chunk);
      parse();
    } catch {
      console.warn("[environments] WebSocket read failed; disconnecting");
      socket.destroy();
    }
  };
  socket.on("data", receive);
  socket.on("close", () => handlers.onClose());
  // After the caller has stored the link: bytes that came with the upgrade.
  setImmediate(receive);
  return link;
}
