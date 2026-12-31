// Types derived from a route key, and the one place that turns a key plus
// its arguments into a request path and init. Both sides import these.
import type { ApiRoutes } from "./routes";

export type ApiKey<R = ApiRoutes> = keyof R & string;

type PathOf<K> = K extends `${string} ${infer P}` ? P : never;
type ParamNames<P> = P extends `${string}{${infer N}}${infer Rest}`
  ? (N extends `${infer M}:path` ? M : N) | ParamNames<Rest>
  : never;

type ApiParams<K> = {
  [N in ParamNames<PathOf<K>>]: string;
};
type ApiQuery<K extends ApiKey<R>, R = ApiRoutes> = R[K] extends {
  query: infer Q;
}
  ? Partial<Q>
  : never;
export type ApiBody<K extends ApiKey<R>, R = ApiRoutes> = R[K] extends {
  body: infer B;
}
  ? B
  : never;
export type ApiReply<K extends ApiKey<R>, R = ApiRoutes> = R[K] extends {
  reply: infer Reply;
}
  ? Reply
  : never;

export type ApiFields<K extends ApiKey<R>, R = ApiRoutes> = {
  readonly [N in keyof ApiBody<K, R>]?: unknown;
};

export type ApiArgs<K extends ApiKey<R>, R = ApiRoutes> = ([
  ParamNames<PathOf<K>>,
] extends [never]
  ? { params?: never }
  : { params: ApiParams<K> }) &
  ([ApiBody<K, R>] extends [never]
    ? { body?: never }
    : { body: ApiBody<K, R> }) & {
    query?: ApiQuery<K, R>;
    init?: RequestInit;
  };

export interface ApiResponse<
  K extends ApiKey<R>,
  R = ApiRoutes,
> extends Response {
  json(): Promise<ApiReply<K, R>>;
}

/** The method and path of a key, split once. */
export function apiRoute(key: string): { method: string; path: string } {
  const space = key.indexOf(" ");
  return { method: key.slice(0, space), path: key.slice(space + 1) };
}

export function encodePathValue(value: string): string {
  if (/(?:^|[\\/]|%2f|%5c)(?:\.|%2e){1,2}(?=$|[\\/]|%2f|%5c)/i.test(value))
    throw new Error("Invalid path segment");
  return encodeURIComponent(value);
}

/** The path and query of a listed route, for a link, image or stream. */
export function apiPath<K extends ApiKey<R>, R = ApiRoutes>(
  key: K,
  args: Omit<ApiArgs<K, R>, "body" | "init">,
): string {
  return apiRequest<K, R>(key, args as ApiArgs<K, R>).path;
}

/** The path, method, headers and JSON body for one call. */
export function apiRequest<K extends ApiKey<R>, R = ApiRoutes>(
  key: K,
  args: ApiArgs<K, R>,
): { path: string; init: RequestInit } {
  const { method, path } = apiRoute(key);
  const params = (args.params ?? {}) as Record<string, string>;
  let url = path.replace(/\{(\w+)(?::path)?\}/g, (_match, name: string) =>
    encodePathValue(params[name]!),
  );
  const query = Object.entries(args.query ?? {}).filter(
    ([, value]) => value !== undefined && value !== null,
  );
  if (query.length)
    url += `?${new URLSearchParams(
      query.flatMap(([n, v]): [string, string][] =>
        Array.isArray(v)
          ? v.map((item) => [n, String(item)])
          : [[n, String(v)]],
      ),
    )}`;
  const init: RequestInit = { ...args.init, method };
  if (args.body !== undefined) {
    const headers = new Headers(args.init?.headers);
    headers.set("Content-Type", "application/json");
    init.headers = headers;
    init.body = JSON.stringify(args.body);
  }
  return { path: url, init };
}
