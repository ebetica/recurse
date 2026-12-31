// The `./recurse serve` process: the tunnel listener, the loopback listener
// for agents' calls back to their server, and the minute sweep (the 24 h stop,
// forgotten servers, trash). Its only public routes are `hello` and the
// tunnel, guarded by the environment token and each paired server's secret.
import type { ServerWebSocket } from "bun";
import { fileURLToPath } from "node:url";

import {
  decodeFrame,
  HEARTBEAT_MS,
  HELLO_PATH,
  LEGACY_PATHS,
  environmentVersion,
  MAX_HTTP_BODY,
  MAX_MESSAGE,
  SILENCE_MS,
  TUNNEL_PATH,
} from "../index";
import {
  AttemptLimits,
  MIN_TOKEN_LENGTH,
  tokenDigest,
  tokenMatches,
} from "./credentials";
import { ServerSession, type TunnelLink } from "./session";
import { digest, ID_PATTERN, matches, EnvironmentStore } from "./store";

const SWEEP_MS = 60_000;
/** Longer than the server takes to give up, so waking from a pause never closes a tunnel it still holds. */
const CLOSE_AFTER_MS = SILENCE_MS + 3 * HEARTBEAT_MS;
/** This install's folder; the server runs hooks with its Bun and files. */
const INSTALL_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const TRASH_BATCH = 200;

interface EnvironmentOptions {
  retire(path: string, root: string): boolean;
  sweepTrash(root: string, limit: number): number;
  dataDir: string;
  port: number;
  hostname?: string;
  /** Serve plain HTTP, for behind the user's own TLS proxy. */
  plain?: boolean;
  tlsCert?: string;
  tlsKey?: string;
  /** The token's digest comes from here when set (RECURSE_ENVIRONMENT_TOKEN). */
  token?: string;
  tokenOnce?: boolean;
  release: string;
  env: Record<string, string | undefined>;
  now?: () => number;
}

interface Environment {
  port: number;
  /** The address to paste in Settings, with the pinned fingerprint. */
  address(host: string): string;
  /** Run the minute sweep now. */
  sweep(): void;
  /** Close every tunnel, as a network drop would. */
  dropTunnels(): void;
  /** How many refused attempts are being held a second right now. */
  heldRefusals(): number;
  /** While true, new tunnels are refused as if the network were down. */
  unreachable: boolean;
  stop(): Promise<void>;
}

interface SocketData {
  server: string;
  nonce: string;
  received: number;
  lastSeen: number;
  /** Until then, messages may have waited out a pause: lists of live agents are refused. */
  lateUntil: number;
}

const ENVIRONMENT_ENV = ["HOME", "PATH", "USER", "LOGNAME", "LANG", "TZ"];

export async function startEnvironment(
  options: EnvironmentOptions,
): Promise<Environment> {
  if (options.token !== undefined && options.token.length < MIN_TOKEN_LENGTH)
    throw new Error(
      `RECURSE_ENVIRONMENT_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters`,
    );
  const store = new EnvironmentStore(options.dataDir);
  await store.init();
  const now = options.now ?? Date.now;
  const tls = options.plain
    ? null
    : options.tlsCert && options.tlsKey
      ? await store.loadCertificate(options.tlsCert, options.tlsKey)
      : await store.certificate();
  // Agents' commands get only these of the environment's own variables; the
  // server adds the agent's (registry.ts remoteEnvironment).
  const env: Record<string, string> = {};
  for (const name of ENVIRONMENT_ENV) {
    const value = options.env[name];
    if (value !== undefined) env[name] = value;
  }
  const tokens = new Map<string, { server: string; agent: string }>();
  const sessions = new Map<string, ServerSession>();
  const sockets = new Set<ServerWebSocket<SocketData>>();
  const version = {
    ...environmentVersion(options.release),
    install: { bun: process.execPath, root: INSTALL_ROOT },
  };

  const agents = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: MAX_HTTP_BODY,
    async fetch(request) {
      const token = request.headers.get("x-loopback-token") ?? "";
      const owner = tokens.get(digest(token));
      if (owner === undefined)
        return Response.json(
          { detail: "unknown agent token" },
          { status: 401 },
        );
      const session = sessions.get(owner.server);
      if (session === undefined)
        return Response.json(
          { detail: "server not connected" },
          { status: 503 },
        );
      return await session.call(request, owner.agent);
    },
  });

  const context = {
    retire: options.retire,
    store,
    now,
    version,
    env,
    agentPort: () => agents.port!,
    registerToken: (token: string, server: string, agent: string) => {
      for (const [key, owner] of tokens)
        if (owner.server === server && owner.agent === agent)
          tokens.delete(key);
      tokens.set(digest(token), { server, agent });
    },
    forgetToken: (server: string, agent: string) => {
      for (const [key, owner] of tokens)
        if (owner.server === server && owner.agent === agent)
          tokens.delete(key);
    },
  };
  const sessionFor = (server: string) => {
    let session = sessions.get(server);
    if (session === undefined || session.revoked) {
      session = new ServerSession(server, context);
      sessions.set(server, session);
    }
    return session;
  };
  function onSocket(socket: ServerWebSocket<SocketData>, work: () => void) {
    try {
      work();
    } catch {
      console.warn("[serve] tunnel failed; disconnecting");
      socket.close();
    }
  }
  const links = new WeakMap<ServerWebSocket<SocketData>, TunnelLink>();
  const linkFor = (socket: ServerWebSocket<SocketData>) => {
    let link = links.get(socket);
    if (link === undefined) {
      link = {
        send: (data) => onSocket(socket, () => socket.sendBinary(data)),
        close: () => socket.close(),
      };
      links.set(socket, link);
    }
    return link;
  };

  const limits = new AttemptLimits(now);
  const envDigest =
    options.token === undefined ? null : await tokenDigest(options.token);
  const once = options.tokenOnce === true ? options.token : undefined;
  let spent = once !== undefined && (await store.tokenSpent(once));
  /** Null when the tunnel may open; a paired server needs only its secret. */
  const checkCredentials = async (
    serverId: string,
    secret: string,
    bearer: string,
  ): Promise<Response | null> => {
    const paired = await store.serverSecret(serverId);
    if (paired !== null)
      return matches(secret, paired)
        ? null
        : await limits.refuse(
            refuse(403, `server secret refused for ${serverId}`),
          );
    if (!limits.beginTokenCheck())
      return refuse(429, "too many wrong tokens; try again in a minute");
    let ok = false;
    try {
      const stored = envDigest ?? (await store.tokenDigest());
      ok = stored !== null && (await tokenMatches(bearer, stored));
      // Checked and set without a pause, so two attempts can't both pair.
      if (ok && once !== undefined) {
        ok = !spent;
        spent = true;
      }
    } finally {
      limits.endTokenCheck(!ok);
    }
    if (!ok)
      return await limits.refuse(refuse(401, "environment token refused"));
    // Spent first, so a crash before the pairing is recorded can't leave it usable.
    if (once !== undefined) await store.spendToken(once);
    await store.recordServerSecret(serverId, secret);
    return null;
  };
  const refuse = (status: number, detail: string) =>
    Response.json({ detail }, { status });
  const environment: Environment = {
    port: 0,
    unreachable: false,
    address: (host) =>
      tls === null
        ? `http://${host}:${listener.port}`
        : `https://${host}:${listener.port}#sha256=${tls.fingerprint}`,
    sweep() {
      for (const [id, session] of sessions) {
        session.sweep();
        void store
          .serverSecret(id)
          .then((secret) => {
            if (secret !== null || sessions.get(id) !== session) return;
            sessions.delete(id);
            for (const [token, owner] of tokens)
              if (owner.server === id) tokens.delete(token);
            return session.revoke();
          })
          .catch(() =>
            console.warn("[serve] could not check or revoke a pairing"),
          );
      }
      options.sweepTrash(store.trash, TRASH_BATCH);
      for (const session of sessions.values())
        options.sweepTrash(session.trash, TRASH_BATCH);
    },
    heldRefusals: () => limits.held,
    dropTunnels() {
      for (const socket of sockets) socket.close();
    },
    async stop() {
      clearInterval(timer);
      clearInterval(sweeper);
      await Promise.all(
        [...sessions.values()].map((session) => session.stopAll()),
      );
      await listener.stop(true);
      await agents.stop(true);
    },
  };

  const listener = Bun.serve<SocketData>({
    hostname: options.hostname ?? "0.0.0.0",
    port: options.port,
    ...(tls === null ? {} : { tls: { cert: tls.cert, key: tls.key } }),
    async fetch(request, server) {
      const url = new URL(request.url);
      // Servers not yet updated dial the routes' names before the rename.
      const path =
        url.pathname === LEGACY_PATHS[HELLO_PATH]
          ? HELLO_PATH
          : url.pathname === LEGACY_PATHS[TUNNEL_PATH]
            ? TUNNEL_PATH
            : url.pathname;
      if (path === HELLO_PATH && request.method === "GET")
        return Response.json(
          { api: version.api, piEnv: version.piEnv },
          {
            headers: { "cache-control": "no-store" },
          },
        );
      if (path !== TUNNEL_PATH) return refuse(404, "not found");
      if (environment.unreachable) return refuse(503, "unreachable");
      const serverId = request.headers.get("x-recurse-server-id") ?? "";
      const secret = request.headers.get("x-recurse-server-secret") ?? "";
      const nonce = request.headers.get("x-recurse-session") ?? "";
      const received = Number(request.headers.get("x-recurse-received") ?? "0");
      if (
        !ID_PATTERN.test(serverId) ||
        secret.length < 32 ||
        nonce === "" ||
        !Number.isInteger(received)
      )
        return refuse(400, "missing server id, secret or session");
      const bearer =
        /^Bearer (.+)$/u.exec(
          request.headers.get("authorization") ?? "",
        )?.[1] ?? "";
      const refusal = await checkCredentials(serverId, secret, bearer);
      if (refusal !== null) return refusal;
      const data: SocketData = {
        server: serverId,
        nonce,
        received,
        lastSeen: Date.now(),
        lateUntil: 0,
      };
      if (server.upgrade(request, { data })) return undefined;
      return refuse(400, "expected a WebSocket upgrade");
    },
    websocket: {
      maxPayloadLength: MAX_MESSAGE,
      // Past this Bun drops frames; the session holds output back far earlier.
      backpressureLimit: 512 * 1024 * 1024,
      open(socket) {
        sockets.add(socket);
        onSocket(socket, () =>
          sessionFor(socket.data.server).attach(
            linkFor(socket),
            socket.data.nonce,
            socket.data.received,
          ),
        );
      },
      message(socket, message) {
        onSocket(socket, () => {
          const at = Date.now();
          if (at - socket.data.lastSeen > 2 * HEARTBEAT_MS)
            socket.data.lateUntil = at + HEARTBEAT_MS;
          socket.data.lastSeen = at;
          if (typeof message === "string") return;
          const frame = decodeFrame(
            new Uint8Array(
              message.buffer,
              message.byteOffset,
              message.byteLength,
            ),
          );
          if (frame === null) return;
          const session = sessionFor(socket.data.server);
          if (!session.owns(linkFor(socket))) return;
          session.receive(frame, at < socket.data.lateUntil);
          if (frame.seq !== 0) session.acknowledge();
        });
      },
      close(socket) {
        sockets.delete(socket);
        sessions.get(socket.data.server)?.detach(linkFor(socket));
      },
    },
  });
  environment.port = listener.port!;

  const timer = setInterval(() => {
    for (const socket of sockets) {
      if (Date.now() - socket.data.lastSeen > CLOSE_AFTER_MS) socket.close();
      else
        onSocket(socket, () => sessions.get(socket.data.server)?.acknowledge());
    }
  }, HEARTBEAT_MS);
  const sweeper = setInterval(() => {
    try {
      environment.sweep();
    } catch {
      console.warn("[serve] sweep failed");
    }
  }, SWEEP_MS);
  return environment;
}
