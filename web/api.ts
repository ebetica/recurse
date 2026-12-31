// Fetch/auth and per-client health: only core failures start outages.
// Authenticated successes recover; aborts/optional failures are neutral.
// Home 401s reload (guests see the link-ended page); stale cookies first
// verify a renewed session. Caller cancellation owns streamed bodies.
import type { ApiRoutes } from "../src/shared/api/routes";
import { ConnectionHealth, type RequestOutcome } from "./connection/health.js";
import { interactionTrace } from "./interaction-timing.js";
import { guest, showLinkEnded } from "./access.js";
import {
  apiRequest as listedRequest,
  type ApiArgs,
  type ApiKey,
  type ApiResponse,
} from "../src/shared/api/index.js";

interface ApiHealthOptions {
  availability?: "core" | "optional";
  timeoutMs?: number;
  /** Instead of a time limit: end once no data has arrived for this long. */
  idleMs?: number;
  /** Called for each piece of data that arrives; needs idleMs. */
  onData?: () => void;
  renewsSession?: boolean;
}

/** For reads: a hung one frees its connection and whatever waits for it. */
export const PAGE_READ = { idleMs: 30_000 } as const;

let sessionGeneration = 0;
const sessionChanges = new Set<Promise<void>>();
let sessionCheck: Promise<boolean> | null = null;

function currentSessionWorks(): Promise<boolean> {
  return (sessionCheck ??= fetch("/api/status?session-check", {
    cache: "no-store",
    credentials: "same-origin",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  })
    .then(
      (response) => response.status === 200,
      () => false,
    )
    .finally(() => {
      sessionCheck = null;
    }));
}

const monotonicNow = (): number =>
  typeof performance !== "undefined" ? performance.now() : Date.now();
const browserOnline = (): boolean =>
  typeof navigator === "undefined" || navigator.onLine !== false;

export const connectionHealth = new ConnectionHealth(
  monotonicNow,
  browserOnline(),
);

export function responseOutcome(status: number): RequestOutcome {
  if (status === 401) return "auth-expired";
  if ((status >= 200 && status < 300) || status === 304) return "success";
  if (status >= 500) return "unavailable";
  return "neutral";
}

/** Restart the limit with every piece of data. A copy is read here: the tools
 * of a browser lose a reply that the page reads piece by piece. */
async function watch(
  copy: Response,
  startLimit: () => void,
  onData?: () => void,
): Promise<void> {
  const reader = copy.body?.getReader();
  try {
    do {
      startLimit();
      onData?.();
    } while (reader && !(await reader.read()).done);
  } catch {}
}

async function apiRequest<T>(
  health: ConnectionHealth,
  home: boolean,
  path: string,
  opts: RequestInit,
  healthOptions: ApiHealthOptions,
  consume?: (response: Response) => Promise<T>,
): Promise<{ response: Response; data: T | undefined }> {
  const availability = healthOptions.availability || "optional";
  const request = health.begin(availability);
  const generation = sessionGeneration;
  let finishSessionChange: (() => void) | undefined;
  const sessionChange =
    home && healthOptions.renewsSession
      ? new Promise<void>((resolve) => {
          finishSessionChange = resolve;
        })
      : null;
  if (sessionChange) sessionChanges.add(sessionChange);
  const controller = new AbortController();
  const callerSignal = opts.signal;
  let callerAborted = callerSignal?.aborted || false;
  let timedOut = false;
  let bodyOpen = false;
  const onCallerAbort = () => {
    callerAborted = true;
    controller.abort();
  };
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  if (callerAborted) controller.abort();
  // Invariant: Core reads are shorter than the poller's wedge
  // escape. Optional uploads/provider exchanges keep their existing
  // browser-managed lifetime unless a caller explicitly supplies a timeout.
  const { idleMs } = healthOptions;
  const limitMs =
    idleMs ??
    healthOptions.timeoutMs ??
    (availability === "core" || sessionChange ? 10_000 : 0);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const startLimit = () => {
    clearTimeout(timeout);
    if (limitMs > 0)
      timeout = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error("Network error. Try again."));
      }, limitMs);
  };
  startLimit();
  try {
    const headers = new Headers(opts.headers);
    const trace = interactionTrace();
    if (trace && !headers.has("x-recurse-trace"))
      headers.set("x-recurse-trace", trace);
    const response = await fetch(path, {
      ...opts,
      headers,
      // Invariant: Never AbortSignal.any here. Safari collects the combined
      // signal while fetch waits, and then no timeout or abort reaches it.
      signal: controller.signal,
    });
    bodyOpen = !consume;
    if (idleMs) void watch(response.clone(), startLimit, healthOptions.onData);
    // Invariant: Keep timeout/abort ownership through body consumption. Headers
    // cannot settle health or release a probe whose body is stuck.
    if (sessionChange && response.ok) sessionGeneration++;
    const data = consume ? await consume(response) : undefined;
    let outcome =
      !home && response.status === 424
        ? "auth-expired"
        : !home && response.status === 401
          ? "neutral"
          : responseOutcome(response.status);
    if (home && outcome === "auth-expired" && !sessionChange) {
      await Promise.all(sessionChanges);
      // Invariant: Old-cookie reads may finish after a credential write. Only
      // a fresh authenticated response can suppress their expired-session UI.
      if (generation !== sessionGeneration && (await currentSessionWorks()))
        outcome = "neutral";
    }
    const authWasExpired = health.snapshot().phase === "auth-expired";
    health.settle(
      !home && response.status === 502
        ? { ...request, availability: "core" }
        : request,
      outcome,
    );
    if (
      home &&
      outcome === "auth-expired" &&
      !authWasExpired &&
      health.snapshot().phase === "auth-expired"
    ) {
      // Invariant: 401 is the server's expired-cookie response. Its 403
      // responses are authenticated request/CSRF errors, classified as neutral
      // above rather than either session expiry or a disconnected server.
      // A guest's only credential is its link, which the server refused.
      if (guest) showLinkEnded();
      else if (typeof window !== "undefined") {
        const expired = new Event("recurse:auth-expired", { cancelable: true });
        if (window.dispatchEvent(expired)) window.location.reload();
      } else if (typeof location !== "undefined") {
        location.reload();
      }
    }
    return { response, data };
  } catch (error) {
    if (callerAborted || (!timedOut && controller.signal.aborted))
      health.settle(request, "cancelled");
    else health.settle(request, "unavailable");
    throw error;
  } finally {
    if (sessionChange) {
      sessionChanges.delete(sessionChange);
      finishSessionChange?.();
    }
    clearTimeout(timeout);
    // A body the caller still reads, such as a stream, stays abortable.
    if (!bodyOpen) callerSignal?.removeEventListener("abort", onCallerAbort);
  }
}

/** Read the whole body inside the request's limit, so a reply that stalls
 * after its headers fails instead of hanging the caller. */
async function buffered(response: Response): Promise<Response> {
  return new Response(
    [204, 205, 304].includes(response.status)
      ? null
      : await response.arrayBuffer(),
    {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    },
  );
}

export function createApiClient(
  health: ConnectionHealth,
  home: boolean,
  listedUrl: (path: string) => string = (path) => path,
) {
  /** With a time limit the body counts too; without one it may be a stream. */
  const api = async (
    path: string,
    opts: RequestInit = {},
    healthOptions: ApiHealthOptions = {},
  ): Promise<Response> => {
    const limited =
      healthOptions.idleMs ??
      healthOptions.timeoutMs ??
      healthOptions.availability === "core";
    const { response, data } = await apiRequest(
      health,
      home,
      path,
      opts,
      healthOptions,
      limited ? buffered : undefined,
    );
    return data ?? response;
  };
  const apiJson = async <T>(
    path: string,
    opts: RequestInit = {},
    healthOptions: ApiHealthOptions = {},
  ): Promise<{ response: Response; data: T }> => {
    const result = await apiRequest(
      health,
      home,
      path,
      opts,
      healthOptions,
      (response) => response.json() as Promise<T>,
    );
    return { response: result.response, data: result.data as T };
  };
  const jpost = (
    path: string,
    body?: unknown,
    healthOptions?: ApiHealthOptions,
  ): Promise<Response> =>
    api(
      path,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body || {}),
      },
      healthOptions,
    );
  /** A route on src/shared/api's list: typed path, body and `json()`. */
  const call = async <K extends ApiKey<R>, R = ApiRoutes>(
    key: K,
    ...[args, healthOptions]: CallArgs<K, R>
  ): Promise<ApiResponse<K, R>> => {
    const { path, init } = listedRequest<K, R>(
      key,
      (args ?? {}) as ApiArgs<K, R>,
    );
    const { data } = await apiRequest(
      health,
      home,
      listedUrl(path),
      init,
      healthOptions ?? {},
      buffered,
    );
    return data as ApiResponse<K, R>;
  };
  return { api, apiJson, jpost, call };
}

type CallArgs<K extends ApiKey<R>, R = ApiRoutes> =
  {} extends ApiArgs<K, R>
    ? [args?: ApiArgs<K, R>, healthOptions?: ApiHealthOptions]
    : [args: ApiArgs<K, R>, healthOptions?: ApiHealthOptions];

export const { api, jpost, call } = createApiClient(connectionHealth, true);
