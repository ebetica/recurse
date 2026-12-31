// Authenticate before decode: CSRF, scoped bearer, local/loopback/session.
// Service calls never grant owner rights; agent markers narrow key routes.
// Joined duplicate headers fail closed; every session-cookie copy must verify.
// Owner routes refuse agent markers; callback tokens reach one route only.

import { constants } from "node:fs";
import { BRAND_ICON_NAMES } from "../branding";
import { pluginAddresses } from "../extensions/plugins";
import { open, readFile, rename } from "node:fs/promises";
import { isIP, isIPv6 } from "node:net";
import { join } from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";

import {
  BACKEND_KEY_PREFIX,
  backendKeyAllowed,
  backendAgentAllowed,
  type BackendKeys,
} from "../auth/backend_keys";
import {
  API_KEY_PREFIX,
  apiKeyAllowed,
  GUEST_COOKIE,
  guestName,
  inScope,
  type ApiKeys,
  type ShareLinks,
} from "../auth";
import { CALLBACK_TOKEN_PREFIX } from "../backends/connected";
import { AGENT_TOKEN_PREFIX } from "../auth/agent_token";
import { keyedLabel } from "../shared/backend_label";
import type { Points } from "../shared/extension_points";
import {
  COOKIE_NAME,
  sessionCookieHeader,
  type OwnerAuth,
} from "../auth/session";
import { htmlEscape } from "../shared/html_escape";
import { type ProxySignIn } from "../proxy_sign_in";
import type { ProxyJwtVerifier } from "../auth";
import {
  jwtIdentity,
  proxyIdentity,
  rejectionLog,
  type IdentitySource,
} from "./proxy_identity";
import { EVENT_STREAM } from "./conversation_events";
import { EXPLORER_EDIT_BYTES } from "./explorer_io";
import {
  DEFAULT_TRUSTED_PROXIES,
  isTrustedProxy,
  type TrustedProxies,
} from "../trusted_proxies";
import { MAX_UPLOAD_BODY_BYTES } from "../agents/runtime/attachments";
import {
  SERVICE_BODY_MAX_BYTES,
  serviceCapability,
  validateServicePolicy,
  type ServiceAuth,
  type ServicePolicy,
} from "../auth/service";
import { pyStrip } from "../auth/provider_store";
import {
  DEBUG,
  INFO,
  logEvent,
  type RuntimeLogger,
} from "../observability/runtime_logging";
import { parsePythonJson } from "../utils/python-json";
import type { Middleware } from "../http_server";
import {
  authMethod,
  decodePersonName,
  PERSON_COOKIE,
  PERSON_HEADER,
} from "./request";
import {
  HttpError,
  errorResponse,
  jsonResponse,
  type Exchange,
} from "./router";
import { loopbackAudience } from "./route_audience";
import { guestRoute, sharedLinkPath, type guestPolicy } from "./guest_routes";

export const LOGIN_MAX_FREE = 5;
const LOGIN_LOCK_BASE = 1.0;
export const LOGIN_LOCK_CAP = 300.0;
export const LOGIN_FORGET = 3600.0;
export const LOGIN_PASSWORD_MAX_CHARS = 1024;
const LOGIN_BODY_MAX_BYTES = 16 * 1024;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "::1"]);

const valueError = (message: string) =>
  Object.assign(new Error(message), { name: "ValueError" });

const SCHEME_CHARS = /^[A-Za-z0-9+\-.]+$/;

// `urllib.parse.urlsplit(url).netloc` (Python 3.12), raising as Python does.
export function urlsplitNetloc(input: string): string {
  let url = input.replace(/^[\x00-\x20]+/, "").replace(/[\t\r\n]/g, "");
  const colon = url.indexOf(":");
  if (
    colon > 0 &&
    /^[A-Za-z]/.test(url) &&
    SCHEME_CHARS.test(url.slice(0, colon))
  )
    url = url.slice(colon + 1);
  if (!url.startsWith("//")) return "";
  let end = url.length;
  for (const delimiter of ["/", "?", "#"]) {
    const at = url.indexOf(delimiter, 2);
    if (at >= 0) end = Math.min(end, at);
  }
  const netloc = url.slice(2, end);
  const open = netloc.includes("[");
  const close = netloc.includes("]");
  if (open !== close) throw valueError("Invalid IPv6 URL");
  if (open) checkBracketedNetloc(netloc);
  checkNetloc(netloc);
  return netloc;
}

function checkBracketedNetloc(netloc: string): void {
  const hostPort = netloc.slice(netloc.lastIndexOf("@") + 1);
  const bracket = hostPort.indexOf("[");
  let hostname: string;
  if (bracket >= 0) {
    if (bracket > 0) throw valueError("Invalid IPv6 URL");
    const bracketed = hostPort.slice(bracket + 1);
    const closeAt = bracketed.indexOf("]");
    hostname = closeAt === -1 ? bracketed : bracketed.slice(0, closeAt);
    const port = closeAt === -1 ? "" : bracketed.slice(closeAt + 1);
    if (port && !port.startsWith(":")) throw valueError("Invalid IPv6 URL");
  } else {
    const at = hostPort.indexOf(":");
    hostname = at === -1 ? hostPort : hostPort.slice(0, at);
  }
  if (hostname.startsWith("v")) {
    if (!/^v[a-fA-F0-9]+\.[^\n]+$/.test(hostname))
      throw valueError("IPvFuture address is invalid");
    return;
  }
  const scope = hostname.indexOf("%");
  const address = scope === -1 ? hostname : hostname.slice(0, scope);
  const zone = scope === -1 ? null : hostname.slice(scope + 1);
  if (!isIPv6(address) || zone === "" || (zone !== null && zone.includes("%")))
    throw valueError("does not appear to be an IPv4 or IPv6 address");
}

function checkNetloc(netloc: string): void {
  if (!netloc || /^[\x00-\x7f]*$/.test(netloc)) return;
  const n = netloc.replace(/[@:#?]/g, "");
  const normalised = n.normalize("NFKC");
  if (n === normalised) return;
  for (const char of "/?#@:")
    if (normalised.includes(char))
      throw valueError(
        `netloc '${netloc}' contains invalid characters under NFKC normalization`,
      );
}

type Headers = { get(name: string): string | null };

const csrfSafe = (method: string) =>
  ["GET", "HEAD", "OPTIONS", "TRACE"].includes(method);

/** Whether a cookie set on this request needs Secure: all but direct HTTP. */
export function secureCookie(ex: Exchange): boolean {
  return (
    !ex.request.headers.get("origin")?.startsWith("http://") ||
    secureTransport(ex)
  );
}

function secureTransport(ex: Exchange) {
  return (
    ex.scheme !== "http" ||
    [...ex.request.headers.keys()].some(
      (name) =>
        name === "forwarded" ||
        name.startsWith("x-forwarded-") ||
        name === "front-end-https" ||
        name === "x-url-scheme",
    )
  );
}

// Mutations require matching Origin/Host; absent Origin refuses cross-site.
// Missing both browser headers permits non-browser callers without ambient
// cookies. Joined Origin/Host/Sec-Fetch-Site fields fail closed. Only a
// trusted proxy's X-Forwarded-Host replaces Host.
export function csrfOk(
  method: string,
  headers: Headers,
  trustedPeer = false,
): boolean {
  if (csrfSafe(method)) return true;
  const origin = headers.get("origin");
  if (origin) {
    const forwarded = trustedPeer ? headers.get("x-forwarded-host") : null;
    const host = forwarded ?? headers.get("host") ?? "";
    // Invariant: A comma means Bun joined repeated headers: refuse (see
    // header).
    if (origin.includes(",") || host.includes(",")) return false;
    return urlsplitNetloc(origin) === host;
  }
  const site = headers.get("sec-fetch-site");
  if (site !== null) return site !== "cross-site" && !site.includes(",");
  return true;
}

/**
 * Throttle key: the client `resolvePeer` resolved from trusted proxies only.
 */
export function throttleKey(ex: Pick<Exchange, "client">): string {
  return ex.client?.host ?? "unknown";
}

/** Per-IP failed-login lockout; in memory, reset by a restart. */
export class LoginThrottle {
  /** ip -> [consecutive fails, locked-until epoch seconds]. */
  readonly fails = new Map<string, [number, number]>();
  constructor(readonly now: () => number = () => Date.now() / 1000) {}

  /** Seconds this IP must wait before another attempt (0 = clear). */
  retryAfter(ip: string, now = this.now()): number {
    const record = this.fails.get(ip);
    if (!record) return 0;
    return Math.max(0, record[1] - now);
  }

  // Count a failure and (re)arm the lockout; attempts while locked escalate.
  recordFail(ip: string, now = this.now()): void {
    const fails = (this.fails.get(ip)?.[0] ?? 0) + 1;
    const delay =
      fails > LOGIN_MAX_FREE
        ? Math.min(
            LOGIN_LOCK_CAP,
            LOGIN_LOCK_BASE * 2 ** (fails - LOGIN_MAX_FREE - 1),
          )
        : 0;
    this.fails.set(ip, [fails, now + delay]);
    this.prune(now);
  }

  recordSuccess(ip: string): void {
    this.fails.delete(ip);
  }

  /** Drop IPs whose lockout elapsed more than LOGIN_FORGET ago. */
  prune(now: number): void {
    for (const [ip, [, until]] of [...this.fails])
      if (now - until > LOGIN_FORGET) this.fails.delete(ip);
  }
}

/** http.cookies._unquote. */
function cookieUnquote(value: string): string {
  if (value.length < 2 || value[0] !== '"' || value.at(-1) !== '"')
    return value;
  return value
    .slice(1, -1)
    .replace(/\\(?:([0-3][0-7][0-7])|(.))/g, (_all, octal, char) =>
      octal ? String.fromCharCode(parseInt(octal, 8)) : char,
    );
}

/** Starlette `cookie_parser`, keeping every value of each name in order. */
export function cookieValues(header: string | null): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!header) return out;
  for (const chunk of header.split(";")) {
    const at = chunk.indexOf("=");
    const key = pyStrip(at === -1 ? "" : chunk.slice(0, at));
    const value = pyStrip(at === -1 ? chunk : chunk.slice(at + 1));
    if (key || value) {
      const list = out.get(key) ?? [];
      list.push(cookieUnquote(value));
      out.set(key, list);
    }
  }
  return out;
}

/** The request's session cookie as Starlette's `request.cookies` gives it. */
export function sessionCookie(ex: Exchange): string | null {
  return (
    cookieValues(ex.request.headers.get("cookie")).get(COOKIE_NAME)?.at(-1) ??
    null
  );
}

/** Every joined chat_auth cookie copy must verify, not only the last. */
async function cookieAuthed(ex: Exchange, owner: OwnerAuth): Promise<boolean> {
  const copies = cookieValues(ex.request.headers.get("cookie")).get(
    COOKIE_NAME,
  );
  if (!copies) return owner.checkToken(null);
  for (const copy of copies) if (!(await owner.checkToken(copy))) return false;
  return true;
}

/** Recheck cookie authority after acquiring the credential-change queue. */
export async function requireCurrentSession(
  ex: Exchange,
  owner: OwnerAuth,
): Promise<void> {
  if (authMethod(ex) === "cookie" && !(await cookieAuthed(ex, owner)))
    throw new HttpError(401, "unauthorized");
}

/**
 * Publish `DATA_DIR/server.json` (0600, atomic rename) with the port and a
 * stable loopback token, keeping an existing token. Returns the token.
 */
export async function publishLoopbackToken(
  dataDir: string,
  port: number,
): Promise<string> {
  const path = join(dataDir, "server.json");
  let token = "";
  let existing: unknown = undefined;
  try {
    existing = parsePythonJson(
      new TextDecoder("utf-8", { fatal: true }).decode(
        new Uint8Array(await readFile(path)),
      ),
    );
  } catch {
    existing = undefined;
  }
  if (existing !== undefined) {
    // Invariant: Python: json.loads(...).get("token") raises on a non-object
    // payload.
    if (
      existing === null ||
      typeof existing !== "object" ||
      Array.isArray(existing)
    )
      throw new TypeError("server.json is not a JSON object");
    const value = (existing as Record<string, unknown>).token;
    token = value ? pyStr(value) : "";
  }
  if (!token) token = randomBytes(32).toString("hex");
  const tmp = join(dataDir, `.${randomBytes(4).toString("hex")}.tmp`);
  const handle = await open(
    tmp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o600,
  );
  try {
    await handle.write(`{"port": ${port}, "token": ${asciiJson(token)}}`);
  } finally {
    await handle.close();
  }
  await rename(tmp, path);
  return token;
}

/** str() of a truthy JSON value; only a string token is ever written. */
function pyStr(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === true) return "True";
  return JSON.stringify(value);
}

/** json.dumps(str) with ensure_ascii. */
function asciiJson(text: string): string {
  return JSON.stringify(text).replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

// A loopback client asking for `/api/`, where local tokens are accepted. The
// socket peer must be loopback too: a remote trusted proxy can't forward one.
function loopbackPeer(ex: Exchange): boolean {
  return (
    ex.client !== null &&
    LOOPBACK_HOSTS.has(ex.client.host) &&
    ex.peer !== null &&
    LOOPBACK_HOSTS.has(ex.peer.host) &&
    ex.path.startsWith("/api/")
  );
}

/**
 * The owner's local CLI credential (server.json) over loopback, or a
 * request the middleware already authenticated with a per-agent token.
 */
export function loopbackAuthenticated(ex: Exchange, token: string): boolean {
  if (ex.state.agent != null && authMethod(ex) === "loopback") return true;
  const supplied = ex.request.headers.get("x-loopback-token");
  if (!supplied || !token) return false;
  const left = new Uint8Array(Buffer.from(supplied, "utf8"));
  const right = new Uint8Array(Buffer.from(token, "utf8"));
  const equal =
    left.length === right.length ? timingSafeEqual(left, right) : false;
  return equal && loopbackPeer(ex);
}

/** The authenticated service principal on this request, if any. */
export function servicePrincipalOf(ex: Exchange): string | null {
  const principal = ex.state.principal;
  return typeof principal === "string" ? principal : null;
}

/** The request-scoped ownership verdict must match (principal, cid) exactly. */
export function serviceOwnsRequest(ex: Exchange, cid: string): boolean {
  const verdict = ex.state.service_conversation_ownership;
  return (
    Array.isArray(verdict) &&
    verdict.length === 2 &&
    verdict[0] === servicePrincipalOf(ex) &&
    verdict[1] === cid
  );
}

export function serviceRequestPolicy(ex: Exchange): ServicePolicy | null {
  return validateServicePolicy(ex.state.service_policy);
}

function auditService(
  logger: RuntimeLogger,
  ex: Exchange,
  action: string,
  cid: string | null = null,
): void {
  logEvent(logger, INFO, "service_request", {
    conversation_id: cid,
    fields: { principal: servicePrincipalOf(ex), action },
  });
}

const HTML = "text/html; charset=utf-8";

export function htmlResponse(
  body: string,
  status = 200,
  headers: Readonly<Record<string, string>> = {},
): Response {
  return new Response(body, {
    status,
    headers: {
      ...headers,
      "content-length": String(Buffer.byteLength(body)),
      "content-type": HTML,
    },
  });
}

type SignIn = Points["request.sign-in"];
interface RequestAuthDeps {
  readonly owner: OwnerAuth;
  readonly signIn?: (base: SignIn) => SignIn | undefined;
  readonly service: ServiceAuth;
  readonly backendKeys?: BackendKeys;
  readonly apiKeys?: ApiKeys;
  /** The token published by `publishLoopbackToken`. */
  readonly loopbackToken: string;
  /** The live agent a per-agent token belongs to (auth/agent_token.ts). */
  readonly agentToken?: (token: string) => Promise<string | null>;
  /** RECURSE_OPERATOR_LOGINS and the plain-header proxy settings. */
  readonly proxySignIn?: ProxySignIn | null;
  /** Verifies RECURSE_PROXY_JWT_HEADER tokens; required in that mode. */
  readonly proxyJwt?: ProxyJwtVerifier | null;
  /** RECURSE_PROXY_SECRET_FILE's contents, required when that is set. */
  readonly proxySecret?: string | null;
  /** Peers whose X-Forwarded-Host counts for CSRF; default 127.0.0.1. */
  readonly trustedProxies?: TrustedProxies;
  /** conversation_store.service_owns_conversation. */
  readonly serviceOwns: (principal: string, cid: string) => Promise<boolean>;
  /** The `web` logger for service audit events. */
  readonly logger: RuntimeLogger;
  /** The connection label a remote's callback token belongs to. */
  readonly remoteEventLabel?: (authorization: string) => string | null;
  /** An owner browser request, with its CSRF-checked Origin if any. */
  readonly ownerSeen?: (origin: string | null) => void;
  /** A connected home's request other than a relay poll or its result. */
  readonly homeSeen?: () => void;
  /** Share links and the agent records their guests' links are bound to. */
  readonly guests?: {
    links: ShareLinks;
    decide: typeof guestPolicy;
    params: (method: string, path: string) => Record<string, string>;
    load: (id: string) => Record<string, unknown> | null;
  };
}

/** Clears a guest cookie (the flags must match the cookie that was set). */
export function clearGuestCookie(secure: boolean): string {
  return `${GUEST_COOKIE}=""; expires=${new Date().toUTCString()}; HttpOnly; Max-Age=0; Path=/; SameSite=lax${secure ? "; Secure" : ""}`;
}

export const GUEST_LINK_INVALID = "This link has expired or was revoked.";

export { authMethod, callerAgent } from "./request";

/**
 * The owner's browser session (cookie, sign-in proxy or local). With
 * `allowBackendKey`, a connected home's backend key also counts.
 */
export function isOwner(
  ex: Exchange,
  { allowBackendKey = false }: { allowBackendKey?: boolean } = {},
): boolean {
  const method = String(ex.state.auth_method);
  return (
    method === "cookie" ||
    method === "proxy" ||
    method === "local" ||
    (allowBackendKey && method === "backend-key")
  );
}

/** Fail closed on raw marker presence, even with an invalid agent id. */
export function agentMarked(ex: Exchange): boolean {
  return (
    ex.request.headers.has("x-recurse-agent") ||
    ex.request.headers.has("x-recurse-agent-caller") ||
    ex.state.backend_agent != null ||
    ex.state.agent != null ||
    ex.state.api_key != null ||
    ex.state.guest != null
  );
}

function ownerConversationPath(path: string): boolean {
  return /^\/api\/conversations\/[^/]+\/(safety|take-over|pin|promote|path-image|unread|remove-blocked-prompt|remove-permission)$/.test(
    path.replace(/\/+$/, ""),
  );
}

const restricted = [...pluginAddresses.values()].filter(
  (p) => (p.owner && !ownerOnlyPath(p.path)) || p.limit,
);
function ownerOnlyPath(path: string): boolean {
  const normalized = path.replace(/\/+$/, "");
  return (
    normalized === "/api/settings" ||
    normalized.startsWith("/api/settings/") ||
    normalized === "/api/pi" ||
    normalized.startsWith("/api/sidebar/") ||
    normalized === "/api/v1/agents/tags" ||
    normalized.startsWith("/api/pi/") ||
    ["/login", "/logout", "/api/password"].includes(normalized) ||
    ownerConversationPath(normalized)
  );
}

/** Only a page visit can start a session. No plugin can turn a background
 * request, marked call or upgrade into an owner or a login redirect. */
async function pluginSignIn(
  ex: Exchange,
  check: SignIn,
  auth: OwnerAuth,
  session: boolean,
  trustedPeer: boolean,
  owner: (ex: Exchange) => Promise<Response>,
) {
  const { headers, method, signal } = ex.request;
  const mode = headers.get("sec-fetch-mode");
  const accept = headers.get("accept")?.toLowerCase();
  const unmarked =
    method === "GET" &&
    ex.path !== "/api" &&
    !ex.path.startsWith("/api/") &&
    !headers.has("upgrade") &&
    !accept?.includes(EVENT_STREAM) &&
    !headers.has("x-recurse-plugin") &&
    !headers.has("x-loopback-token") &&
    !agentMarked(ex);
  const page =
    unmarked &&
    ((mode === "navigate" && headers.get("sec-fetch-dest") === "document") ||
      (accept?.includes("text/html") &&
        ![...headers.keys()].some((name) => name.startsWith("sec-fetch-"))));
  const login = ex.path.startsWith("/login/");
  const asset = unmarked && login;
  const unauthorized = () =>
    errorResponse(new HttpError(401, "unauthorized"), ex.path);
  if (!session && !page && !asset) return unauthorized();
  let cookie: string | undefined;
  try {
    const url = new URL(ex.url);
    const host = trustedPeer && headers.get("x-forwarded-host");
    if (host) {
      if (/[,\\/@?#\s]/.test(host)) return unauthorized();
      url.port = "";
      url.host = host;
    }
    url.protocol = ex.scheme;
    const choice = await check({
      method,
      url,
      headers: new Headers(headers),
      signal,
    });
    signal.throwIfAborted();
    if (choice instanceof Response)
      return page || asset ? new Response(choice.body, choice) : unauthorized();
    if (!page && (!session || login)) return unauthorized();
    if (choice !== "signed-in")
      return page ? htmlResponse(await auth.loginPage(), 401) : unauthorized();
    if (!session) {
      cookie = sessionCookieHeader(await auth.makeToken(), secureTransport(ex));
      signal.throwIfAborted();
    }
    if (login || (cookie && ex.path !== "/"))
      return new Response(null, {
        status: 303,
        headers: {
          location: "/",
          ...(cookie && { "set-cookie": cookie }),
          "cache-control": "no-store",
        },
      });
  } catch {
    if (!page) return unauthorized();
    const error =
      "A sign-in plugin failed. Sign in here, then open /plugins/off to turn off plugins.";
    return htmlResponse(await auth.loginPage(error), 401);
  }
  ex.state.auth_method = "cookie";
  const reply = await owner(ex);
  if (cookie) {
    reply.headers.append("set-cookie", cookie);
    reply.headers.set("cache-control", "no-store");
  }
  return reply;
}

/** The auth slot middleware for `composeApp`. */
export function requestAuth(deps: RequestAuthDeps): Middleware {
  const signIn = deps.proxySignIn ?? null;
  if (signIn?.secretFile && !deps.proxySecret)
    throw new Error("RECURSE_PROXY_SECRET_FILE is set but its secret is empty");
  const proxy: IdentitySource | null = signIn?.header
    ? {
        header: signIn.header,
        owners: new Set(signIn.owners),
        secret: signIn.secretFile ? (deps.proxySecret ?? null) : null,
      }
    : null;
  const jwt = signIn?.jwt ?? null;
  if (jwt && !deps.proxyJwt)
    throw new Error("RECURSE_PROXY_JWT_HEADER is set without a verifier");
  const jwtOwners = new Set(signIn?.owners);
  const retryLater = { "retry-after": "30" };
  const proxyHeader = proxy?.header ?? jwt?.header ?? null;
  const rejected = rejectionLog(deps.logger);
  const trustedProxies = deps.trustedProxies ?? DEFAULT_TRUSTED_PROXIES;
  return (next) => async (ex) => {
    const deny = (
      problem: { detail: string; code?: string },
      status: number,
      headers?: Record<string, string>,
    ) =>
      problem.code
        ? jsonResponse(problem, status, headers)
        : errorResponse(
            new HttpError(status, problem.detail, headers),
            ex.path,
          );
    const headers = ex.request.headers;
    const relayPoll =
      ex.path === "/api/relay/requests" ||
      /^\/api\/relay\/requests\/[^/]+\/result$/.test(ex.path);
    const passive =
      relayPoll ||
      (ex.request.method === "GET" &&
        ["/api/status", "/api/version", "/api/tree/events"].includes(ex.path));
    const person = () =>
      decodePersonName(
        cookieValues(headers.get("cookie")).get(PERSON_COOKIE)?.at(-1),
      );
    const owner = (ex: Exchange) => {
      ex.state.person = person();
      if (headers.has("sec-fetch-site"))
        deps.ownerSeen?.(
          ex.request.method === "GET" ? null : headers.get("origin"),
        );
      else if (!passive) deps.homeSeen?.();
      return next(ex);
    };
    const local = ex.path.replace(/^\/api\/backends\/[^/]+\//, "/api/");
    const normalized = local.replace(/\/+$/, "");
    const ownerOnly =
      ownerOnlyPath(ex.path) ||
      restricted.some((p) => p.owner && p.pattern.test(normalized));
    if (ownerOnly && agentMarked(ex))
      return deny(
        {
          detail: headers.has("x-recurse-agent-caller")
            ? "remote agent not allowed here"
            : "only the instance owner can perform this action",
        },
        403,
      );
    const mintKey =
      ex.path === "/api/backend-keys" && ex.request.method === "POST";
    if (
      ex.path === "/login" ||
      mintKey ||
      ex.path === "/api/settings/two-factor" ||
      ex.path === "/api/v1/access/two-factor"
    )
      ex.bodyLimit = LOGIN_BODY_MAX_BYTES;
    if (ex.path === "/api/ui-timing") ex.bodyLimit = 24 * 1024;
    if (
      ex.request.method === "POST" &&
      /^\/api\/(?:backends\/[^/]+\/)?attachments\/?$/.test(ex.path)
    )
      ex.bodyLimit = MAX_UPLOAD_BODY_BYTES;
    for (const p of restricted)
      if (
        p.limit &&
        ex.request.method === p.method &&
        p.pattern.test(local.replace(/\/$/, ""))
      )
        ex.bodyLimit = p.limit;
    if (
      ex.request.method === "PUT" &&
      /^\/api\/(?:backends\/[^/]+\/)?conversations\/[^/]+\/tree\/file\/?$/.test(
        ex.path,
      )
    )
      ex.bodyLimit = EXPLORER_EDIT_BYTES;
    // Invariant: CSRF before auth: a forged cross-site mutation is refused
    // regardless of session state.
    const trustedPeer = isTrustedProxy(trustedProxies, ex.peer?.host);
    if (!csrfOk(ex.request.method, headers, trustedPeer)) {
      if (ex.path.startsWith("/api/"))
        return deny({ detail: "cross-site request blocked" }, 403);
      return htmlResponse("cross-site request blocked", 403);
    }
    // Invariant: A valid bearer is a distinct machine principal, not another
    // way to satisfy the owner cookie. Cookie polls carry no Authorization.
    const authorization = headers.get("authorization");
    if (
      authorization?.toLowerCase().startsWith(`bearer ${BACKEND_KEY_PREFIX}`)
    ) {
      const key = await deps.backendKeys?.verify(
        authorization,
        throttleKey(ex),
      );
      if (!key) {
        if (["/api/relay/requests", "/api/status"].includes(ex.path)) {
          const ip = [ex.client?.host].find(
            (value) => value !== undefined && isIP(value),
          );
          logEvent(deps.logger, INFO, "backend_key_rejected", {
            fields: {
              key_id:
                /^Bearer recurse-link_([a-f0-9]{16})_[a-f0-9]{64}$/i.exec(
                  authorization,
                )?.[1] ?? null,
              route: ex.path,
              ip: ip ?? "unknown",
              user_agent: (headers.get("user-agent") ?? "")
                .replace(
                  /recurse-link_[a-f0-9]{16}_[a-f0-9]{64}/gi,
                  "[redacted]",
                )
                .slice(0, 160),
            },
          });
        }
        return deny({ detail: "unauthorized" }, 401);
      }
      ex.state.auth_method = "backend-key";
      ex.state.principal = `backend-key:${key.name}`;
      ex.state.backend_key_id = key.id;
      const agent = headers.get("x-recurse-agent-caller");
      if (agent !== null) {
        if (
          !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(agent) ||
          !backendAgentAllowed(ex.request.method, ex.path)
        )
          return deny({ detail: "remote agent not allowed here" }, 403);
        ex.state.backend_agent = `${agent}@${keyedLabel(key.name, key.id)}`;
      }
      logEvent(deps.logger, DEBUG, "backend_key_request", {
        fields: { name: key.name, method: ex.request.method, route: ex.path },
      });
      if (!backendKeyAllowed(ex.request.method, ex.path))
        return deny({ detail: "backend key not allowed here" }, 403);
      if (agent === null)
        ex.state.person = decodePersonName(headers.get(PERSON_HEADER));
      if (!passive) deps.homeSeen?.();
      return next(ex);
    }
    // Invariant: an API key is never the owner or an agent; it reaches
    // only the allowlisted v1 routes, scoped to its subtree by the handlers.
    if (authorization?.toLowerCase().startsWith(`bearer ${API_KEY_PREFIX}`)) {
      const key = await deps.apiKeys?.verify(authorization, throttleKey(ex));
      if (!key)
        return deny({ detail: "unauthorized", code: "unauthorized" }, 401);
      const forbidden = (detail: string) =>
        deny({ detail, code: "forbidden" }, 403);
      if (
        headers.has("x-loopback-token") ||
        headers.has("x-recurse-agent") ||
        headers.has("x-recurse-agent-caller")
      )
        return forbidden("API keys cannot carry agent or loopback credentials");
      if (!apiKeyAllowed(ex.request.method, ex.path))
        return forbidden("API key not allowed here");
      ex.state.auth_method = "api-key";
      ex.state.api_key = key;
      ex.bodyLimit = SERVICE_BODY_MAX_BYTES;
      return next(ex);
    }
    if (headers.has("x-recurse-agent-caller"))
      return deny({ detail: "agent provenance requires a backend key" }, 403);
    if (
      authorization?.toLowerCase().startsWith(`bearer ${CALLBACK_TOKEN_PREFIX}`)
    ) {
      const label =
        ex.path === "/api/remote-events" && ex.request.method === "POST"
          ? deps.remoteEventLabel?.(authorization)
          : null;
      if (!label) return deny({ detail: "unauthorized" }, 401);
      ex.state.auth_method = "remote-callback";
      ex.state.remote_event_label = label;
      return next(ex);
    }
    let caller = null;
    if (ex.path.startsWith("/api/") && headers.get("authorization"))
      caller = await deps.service.principal(
        ex.path,
        headers.get("authorization"),
      );
    if (caller !== null) {
      ex.state.service_policy = caller.policy;
      ex.state.principal = caller.principal;
      ex.state.auth_method = "service";
      const capability = serviceCapability(ex.request.method, ex.path);
      if (capability === null) {
        auditService(deps.logger, ex, "denied");
        return deny({ detail: "service capability denied" }, 403);
      }
      const [action, cid] = capability;
      const policy = serviceRequestPolicy(ex);
      if (policy === null) {
        auditService(deps.logger, ex, "policy.denied", cid);
        return deny({ detail: "service policy unavailable" }, 403);
      }
      if (!policy.scopes.has(action)) {
        auditService(deps.logger, ex, `${action}.denied`, cid);
        return deny({ detail: "service capability denied" }, 403);
      }
      if (cid !== null && !(await deps.serviceOwns(caller.principal, cid))) {
        auditService(deps.logger, ex, `${action}.denied`, cid);
        return deny({ detail: "conversation not found" }, 404);
      }
      if (cid !== null)
        ex.state.service_conversation_ownership = [caller.principal, cid];
      ex.bodyLimit = SERVICE_BODY_MAX_BYTES;
      auditService(deps.logger, ex, action, cid);
      return next(ex);
    }
    // Invariant: a guest cookie is consulted last, only where the request
    // would otherwise be refused, so it never outranks another credential.
    const guest = async (
      login: string | null,
      refuse: () => Response | Promise<Response>,
    ): Promise<Response> => {
      const copies = cookieValues(headers.get("cookie")).get(GUEST_COOKIE);
      const shared = sharedLinkPath(ex.path);
      if (!copies) return shared ? next(ex) : refuse();
      const session = deps.guests
        ? await deps.guests.links.verifyCookies(
            copies,
            deps.guests.load,
            Date.now() / 1000,
          )
        : null;
      if (session) {
        const { links, load } = deps.guests!;
        ex.state.auth_method = "guest";
        ex.state.person = person();
        ex.state.guest = {
          ...session,
          name: ex.state.person ?? login ?? guestName(session.guest_id),
          login,
          recheck: async (cid: string | null) => {
            const now = await links.verifyCookies(
              copies,
              load,
              Date.now() / 1000,
            );
            return (
              now !== null &&
              (cid === null || inScope(now.link.scope, cid, load))
            );
          },
        };
      }
      if (shared) return next(ex);
      if (!session) {
        const clear = { "set-cookie": clearGuestCookie(secureCookie(ex)) };
        return ex.path.startsWith("/api/")
          ? deny(
              { detail: GUEST_LINK_INVALID, code: "guest_link_invalid" },
              401,
              clear,
            )
          : htmlResponse(GUEST_LINK_INVALID, 401, clear);
      }
      const forbidden = (detail: string, code = "forbidden") =>
        deny({ detail, code }, 403);
      if (
        headers.has("authorization") ||
        headers.has("x-loopback-token") ||
        headers.has("x-recurse-agent")
      )
        return forbidden(
          "share links cannot carry agent, loopback or bearer credentials",
        );
      if (!csrfSafe(ex.request.method) && !headers.get("origin"))
        return forbidden("cross-site request blocked");
      // Agent tokens cannot read path-image, but a guest may read inside its shared tree.
      const ownerRoute =
        ownerOnly && !/^\/api\/conversations\/[^/]+\/path-image$/.test(ex.path);
      const route = ownerRoute
        ? null
        : await guestRoute(
            deps.guests!.decide,
            session.link,
            ex.request.method,
            ex.path,
            ex.url.searchParams,
            deps.guests!.params,
          );
      if (route === null)
        return forbidden("share links cannot use this", "guest_refused");
      if (route.write && !session.link.can_message)
        return forbidden("this link can't send messages", "guest_refused");
      if (
        route.write === "json" &&
        (headers.get("content-type") ?? "")
          .split(";")[0]!
          .trim()
          .toLowerCase() !== "application/json"
      )
        return deny({ detail: "send JSON" }, 415);
      // Invariant: an agent outside the link's subtree answers exactly as a
      // missing one, before any handler can read it. Uploads name their
      // conversation as `owner` and never stage an unowned draft.
      const agents =
        route.scope === "agent" || route.scope === "owner"
          ? ex.url.searchParams.getAll(route.scope)
          : [];
      const named =
        route.scope === "cid"
          ? route.cid
          : agents.length === 1 &&
              !(route.scope === "owner" && ex.url.searchParams.has("draft"))
            ? agents[0]!
            : null;
      if (
        route.scope !== "none" &&
        (named == null ||
          (session.link.kind === "artifact" &&
            named !== session.link.scope.agents) ||
          !inScope(session.link.scope, named, deps.guests!.load))
      )
        return deny({ detail: "conversation not found" }, 404);
      return next(ex);
    };
    // Invariant: an identity from an untrusted hop, a bad secret or a joined
    // header is refused, never ignored; it never mints a Recurse cookie.
    let signedInAs: string | null = null;
    if (proxyHeader !== null && headers.has(proxyHeader)) {
      if (headers.has("x-loopback-token") || headers.has("x-recurse-agent"))
        return deny(
          {
            detail: "proxy sign-in cannot carry agent or loopback credentials",
          },
          403,
        );
      const identity = proxy
        ? proxyIdentity(proxy, headers, trustedPeer)
        : await jwtIdentity(deps.proxyJwt!, proxyHeader, jwtOwners, headers);
      if (identity.kind === "unavailable")
        return ex.path.startsWith("/api/")
          ? deny({ detail: identity.detail }, 503, retryLater)
          : htmlResponse(identity.detail, 503, retryLater);
      if (identity.kind !== "signed-in") {
        rejected(
          identity.kind === "rejected" ? identity.reason : "absent",
          ex.peer?.host ?? null,
        );
        return ex.path.startsWith("/api/")
          ? deny({ detail: "unauthorized" }, 401)
          : htmlResponse("sign-in proxy identity refused", 401);
      }
      if (identity.owner) {
        ex.state.auth_method = "proxy";
        ex.state.ownerLogin = identity.login;
        return owner(ex);
      }
      signedInAs = identity.login;
    }
    if (
      ["GET", "HEAD"].includes(ex.request.method) &&
      (ex.path === "/manifest.webmanifest" ||
        ex.path === "/app-icon" ||
        BRAND_ICON_NAMES.some((name) => ex.path === `/static/brand/${name}`))
    )
      return next(ex);
    // Invariant (R8): a local agent is identified by its own token, and the
    // x-recurse-agent header may only repeat it. The owner's server.json
    // token never speaks for an agent.
    const supplied = headers.get("x-loopback-token");
    let agent: string | null = null;
    if (supplied?.startsWith(AGENT_TOKEN_PREFIX)) {
      agent =
        loopbackPeer(ex) && deps.agentToken
          ? await deps.agentToken(supplied)
          : null;
      if (agent === null)
        return deny({ detail: "invalid or revoked agent token" }, 401);
      const claimed = headers.get("x-recurse-agent");
      if (claimed !== null && claimed !== agent)
        return deny(
          { detail: "x-recurse-agent does not match the agent token" },
          403,
        );
      ex.state.agent = agent;
    } else if (
      headers.has("x-recurse-agent") &&
      loopbackAuthenticated(ex, deps.loopbackToken)
    )
      return deny(
        { detail: "agent calls must use the agent's own token" },
        403,
      );
    if (agent !== null || loopbackAuthenticated(ex, deps.loopbackToken)) {
      const audience = loopbackAudience(ex.request.method, ex.path);
      const bundled = [
        "subagent",
        "worktree",
        "hooks",
        "plugins",
        "supervisor",
      ].includes(headers.get("x-recurse-bundled-tool") ?? "");
      if (
        ownerOnly ||
        audience === "web" ||
        (audience === "tool" && !bundled)
      ) {
        if (
          !(await deps.owner.enabled()) ||
          !(await cookieAuthed(ex, deps.owner))
        )
          return ownerOnly
            ? deny({ detail: "instance owner authentication required" }, 403)
            : deny(
                {
                  detail: "web app only: use /api/v1 or tools/subagent.ts",
                  code: "web_only",
                },
                403,
              );
        ex.state.auth_method = "cookie";
        return next(ex);
      }
      ex.state.principal = "loopback";
      ex.state.auth_method = "loopback";
      return next(ex);
    }
    const recovery =
      /^\/plugins\/off\/?$/.test(ex.path) ||
      (ex.request.method === "POST" &&
        (ex.path === "/login" || ex.path === "/logout"));
    const password = await deps.owner.enabled();
    const check: SignIn | undefined =
      !recovery && !mintKey && password
        ? deps.signIn?.(() => (session ? "signed-in" : false))
        : undefined;
    const session: boolean = !!check && (await cookieAuthed(ex, deps.owner));
    if (check) {
      const admit = () =>
        pluginSignIn(ex, check, deps.owner, session, trustedPeer, owner);
      return session || ex.path === "/login" || ex.path.startsWith("/login/")
        ? admit()
        : guest(signedInAs, admit);
    }
    if (proxyHeader === null && !password) {
      ex.state.auth_method = "local";
      return owner(ex);
    }
    const authed = await cookieAuthed(ex, deps.owner);
    if (!authed && ex.path === "/login") return next(ex);
    if (!authed)
      return guest(signedInAs, async () => {
        if (mintKey) return next(ex);
        if (signedInAs !== null) {
          const refusal = `Signed in as ${signedInAs}, which is not this instance's owner.`;
          if (ex.path.startsWith("/api/"))
            return deny({ detail: refusal }, 403);
          return (await deps.owner.enabled())
            ? htmlResponse(await deps.owner.loginPage(refusal), 403)
            : htmlResponse(htmlEscape(refusal), 403);
        }
        if (ex.path.startsWith("/api/"))
          return deny({ detail: "unauthorized" }, 401);
        if (!(await deps.owner.enabled()))
          return htmlResponse("Sign in through your sign-in proxy.", 401);
        return htmlResponse(await deps.owner.loginPage(), 401);
      });
    ex.state.auth_method = "cookie";
    return owner(ex);
  };
}
