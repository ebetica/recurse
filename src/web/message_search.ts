// Authenticated bundled-tool search and bounded plain-text transcript reads.
// Targets come from live records or the archive index, never caller file paths.
// `all` searches live agents; `deleted` adds retained reaped agents; explicit
// archive ids also read cleared history. Narrowed callers see only their reach.
import { callerAgent, isOperator } from "./request_auth";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import {
  SearchBusyError,
  SearchUnavailableError,
  SearchInputError,
  SearchScopeError,
  searchFile,
  selectSearchTargets,
  type MessageSearch,
  type SearchSelection,
} from "../search";
import { TimeoutError, withTimeout } from "../utils/tasks";
import { HttpError, jsonResponse, type Exchange, type Router } from "./router";

interface SearchDeps extends SearchSelection {
  requireReady(): void;
  loopbackAuthenticated(ex: Exchange): boolean;
  search: MessageSearch;
  currentTurn(cid: string): number | undefined;
  /** The agents the caller may read; null reads every agent. */
  readable(ex: Exchange): ((cid: string) => boolean) | null;
}

function authorize(ex: Exchange, deps: SearchDeps): void {
  if (
    !deps.loopbackAuthenticated(ex) &&
    !isOperator(ex, { allowBackendKey: true })
  )
    throw new HttpError(403);
  deps.requireReady();
}

async function boundary(
  ex: Exchange,
  work: (signal: AbortSignal) => Promise<unknown>,
  timeoutMs?: number,
): Promise<Response> {
  try {
    const result = await (timeoutMs === undefined
      ? work(ex.request.signal)
      : withTimeout(work, timeoutMs, ex.request.signal));
    return jsonResponse(result, 200, { "cache-control": "no-store" });
  } catch (error) {
    if (error instanceof SearchInputError)
      throw new HttpError(422, error.message);
    if (error instanceof SearchBusyError)
      throw new HttpError(429, error.message);
    if (error instanceof SearchUnavailableError)
      throw new HttpError(503, error.message);
    if (error instanceof TimeoutError)
      throw new HttpError(
        504,
        "Transcript request timed out; select fewer agents or a smaller range",
      );
    if (ex.request.signal.aborted)
      throw new HttpError(499, "Transcript request cancelled");
    if (error instanceof SearchScopeError)
      throw new HttpError(error.status, error.message);
    throw error;
  }
}

function dateBound(query: URLSearchParams, name: string): number | undefined {
  const raw = query.get(name);
  if (raw === null) return undefined;
  const time = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/.test(
    raw,
  )
    ? Date.parse(raw)
    : NaN;
  const normalized =
    raw.length === 10
      ? `${raw}T00:00:00.000Z`
      : raw.replace(
          /(?:\.(\d{1,3}))?Z$/,
          (_, fraction: string | undefined) =>
            `.${(fraction ?? "").padEnd(3, "0")}Z`,
        );
  if (!Number.isFinite(time) || new Date(time).toISOString() !== normalized)
    throw new HttpError(
      422,
      `invalid ${name}; use a UTC date or ISO timestamp ending Z`,
    );
  return time;
}

async function readLines(
  path: string,
  offset: number,
  limit: number,
  signal: AbortSignal,
): Promise<string> {
  let handle;
  try {
    handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new HttpError(
        404,
        "Transcript not indexed yet; try again after indexing completes",
      );
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile())
      throw new HttpError(422, "Transcript is not a regular file");
    signal.throwIfAborted();
    const stream = handle.createReadStream({ autoClose: false });
    const abort = () =>
      stream.destroy(new Error("Transcript request cancelled"));
    signal.addEventListener("abort", abort, { once: true });
    const chunks: Uint8Array[] = [];
    let line = 1;
    let bytes = 0;
    try {
      for await (const chunk of stream) {
        signal.throwIfAborted();
        const buffer = chunk as Buffer;
        let start = 0;
        while (start < buffer.length && line < offset + limit) {
          const newline = buffer.indexOf(10, start);
          const end = newline < 0 ? buffer.length : newline + 1;
          if (line >= offset) {
            bytes += end - start;
            if (bytes > 256 * 1024)
              throw new HttpError(
                413,
                "Transcript range is too large; use a smaller --limit",
              );
            chunks.push(new Uint8Array(buffer.subarray(start, end)));
          }
          if (newline >= 0) line++;
          start = end;
        }
        if (line >= offset + limit) break;
      }
    } finally {
      signal.removeEventListener("abort", abort);
      stream.destroy();
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await handle.close();
  }
}

export function registerMessageSearch(router: Router, deps: SearchDeps): void {
  router.get("/api/subagent-tool/read", async (ex) => {
    authorize(ex, deps);
    const query = ex.url.searchParams;
    const target = query.get("target") ?? "";
    const offset = query.get("offset") ?? "1";
    const limit = query.get("limit") ?? "200";
    if (
      !target ||
      target.length > 256 ||
      !/^\d+$/.test(offset) ||
      !Number.isSafeInteger(Number(offset)) ||
      Number(offset) < 1 ||
      !/^\d+$/.test(limit) ||
      Number(limit) < 1 ||
      Number(limit) > 2000 ||
      !Number.isSafeInteger(Number(offset) + Number(limit))
    )
      throw new HttpError(
        422,
        "choose a target, positive line offset and limit 1-2000",
      );
    return boundary(
      ex,
      async (signal) => {
        const targets = await selectSearchTargets(
          deps,
          {
            target,
            tree: false,
            all: false,
            deleted: false,
            readable: deps.readable(ex),
          },
          signal,
        );
        const path = searchFile(targets[0]!.path);
        return {
          path,
          offset: Number(offset),
          text: await readLines(path, Number(offset), Number(limit), signal),
        };
      },
      // Plain-text range reads keep a deadline; searches have none.
      15000,
    );
  });
  router.get(
    "/api/subagent-tool/search",
    async (ex) => {
      authorize(ex, deps);
      const query = ex.url.searchParams;
      const text = query.get("q") ?? "";
      const role = query.get("role") ?? undefined;
      const alternatives = query.getAll("or");
      const conversationOnly = query.get("conversation") === "true";
      const since = dateBound(query, "since");
      const until = dateBound(query, "until");
      const cursor = query.get("cursor") ?? undefined;
      const limit = Number(query.get("limit") ?? 20);
      if (
        !text.trim() ||
        text.length > 4096 ||
        /[\r\n\u0000]/.test(text) ||
        alternatives.length > 7 ||
        alternatives.some(
          (term) => !term.trim() || /[\r\n\u0000]/.test(term),
        ) ||
        alternatives.reduce((size, term) => size + term.length, text.length) >
          4096 ||
        (conversationOnly && role !== undefined) ||
        (since !== undefined && until !== undefined && since > until) ||
        (cursor !== undefined && (!cursor || cursor.length > 32768)) ||
        (role !== undefined &&
          !["user", "assistant", "agent", "tool", "tool-result"].includes(
            role,
          )) ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100
      )
        throw new HttpError(
          422,
          "use 1–8 single-line literals (4096 characters total), --conversation or --role, ordered UTC date bounds, a valid cursor and limit 1-100",
        );
      for (const name of ["tree", "all", "deleted", "conversation"])
        if (query.has(name) && !["true", "false"].includes(query.get(name)!))
          throw new HttpError(422, `invalid ${name}`);
      const all = query.get("all") === "true";
      const tree = query.get("tree") === "true";
      const deleted = query.get("deleted") === "true";
      const target =
        query.get("target") ??
        (deps.loopbackAuthenticated(ex) ? (callerAgent(ex) ?? "") : "");
      if ((all && (tree || query.has("target"))) || (!all && !target))
        throw new HttpError(422, "choose an agent or --all, not both");
      return boundary(ex, async (signal) => {
        const targets = await selectSearchTargets(
          deps,
          { target, tree, all, deleted, readable: deps.readable(ex) },
          signal,
        );
        const caller = deps.loopbackAuthenticated(ex) ? callerAgent(ex) : null;
        const first = caller ? deps.currentTurn(caller) : undefined;
        return deps.search.search(targets, {
          query: text,
          // Local callers exclude their own active run.
          ...(caller && first !== undefined
            ? { exclude: { cid: caller, fromEntry: first } }
            : {}),
          role: role as Parameters<MessageSearch["search"]>[1]["role"],
          conversationOnly,
          alternatives,
          since,
          until,
          cursor,
          limit,
          scope: all
            ? deleted
              ? "all+deleted"
              : "all"
            : tree
              ? "tree"
              : "agent",
          signal,
        });
      });
    },
    { longRunning: true },
  );
}
