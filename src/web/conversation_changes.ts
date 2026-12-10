// Changes-pane HTTP routes read the conversation's linked PRs and Git changes.
// Summary and candidate deadlines include working-directory resolution.

import type {
  DiffCandidates,
  DiffState,
  DiffUnavailable,
  FileDiff,
  PullRequestDiff,
  PullRequestFileDiff,
} from "../shared/diff_types";
import { linkedPrList } from "../agents";
import { pyTruthy } from "../agents/runtime";
import { pyStrip } from "../auth";
import { timed, timingDetail } from "../observability";
import { prIdentity } from "../pull_request";
import { abortable, anyAbortSignal } from "../utils";
import {
  CANDIDATE_REQUEST_TIMEOUT_MS,
  cleanBaseRef,
  DIFF_REQUEST_TIMEOUT_MS,
  unavailableDiff,
} from "../workdir_git";
import { dictBody, queryStr } from "./conversation_request";
import { HttpError, type Router } from "./router";

type Rec = Record<string, unknown>;

export interface ConversationChangesRoutesDeps {
  readonly store: {
    load(cid: string): Rec | null;
    /** Copies of the live descendant conversations, parents first. */
    subtree(cid: string): Rec[];
    save(conv: Rec): Promise<unknown>;
    effectiveWorkdir(conv: Rec): string;
  };
  readonly durable?: {
    owns(conv: Rec | null | undefined): boolean;
    effectiveCwd(cid: string): Promise<string | null>;
  };
  /** Starts a background branch PR lookup (agents/conversation_prs.ts). */
  readonly prs: { refresh(cid: string, reason: string): void };
  readonly git: {
    resolveDiffCwd(
      stored: string,
      persisted: string | null,
      signal?: AbortSignal,
    ): Promise<[string, string]>;
    worktreeDiff(
      cwd: string,
      base: string | null,
      source: string,
      signal?: AbortSignal,
      includeUntracked?: boolean,
    ): Promise<DiffState>;
    diffFile(
      cwd: string,
      path: string,
      base: string | null,
      includeContents: boolean,
      snapshot?: string | null,
    ): Promise<FileDiff | DiffUnavailable>;
    pullRequestDiff(
      url: string,
      path: string | null,
      queue: string,
    ): Promise<PullRequestDiff | PullRequestFileDiff | DiffUnavailable>;
    diffCandidates(cwd: string, signal?: AbortSignal): Promise<DiffCandidates>;
  };
  /** Git on the conversation's other environment (null if local; 503 if unreachable). */
  readonly remote?: (cid: string, signal: AbortSignal) => RemoteChanges | null;
}

interface RemoteChanges {
  readonly git: Omit<ConversationChangesRoutesDeps["git"], "pullRequestDiff">;
  /** The agent's folder there; null when unknown. */
  cwd(): Promise<string | null>;
  /** Whether a call there went unanswered. */
  unavailable(): boolean;
}

const UNREACHABLE = "the agent's environment is not answering";

export function registerConversationChangesRoutes(
  router: Router,
  deps: ConversationChangesRoutesDeps,
): void {
  const { store } = deps;

  const diffScope = async (
    conv: Rec,
    signal?: AbortSignal,
    remote: RemoteChanges | null = null,
  ): Promise<[string, string, string | null]> => {
    if (remote) {
      const there = await remote.cwd();
      if (there === null) throw new HttpError(503, UNREACHABLE);
      const [cwd, source] = await remote.git.resolveDiffCwd(
        there,
        null,
        signal,
      );
      if (remote.unavailable()) throw new HttpError(503, UNREACHABLE);
      return [cwd, source, cleanBaseRef(conv.diff_base_ref)];
    }
    let stored: string;
    try {
      stored = store.effectiveWorkdir(conv);
    } catch {
      throw new HttpError(404, "unknown workdir");
    }
    const [cwd, source] = await timed("diff.scope", async () => {
      const persisted = deps.durable?.owns(conv)
        ? await deps.durable.effectiveCwd(String(conv.id))
        : null;
      return deps.git.resolveDiffCwd(stored, persisted, signal);
    });
    return [cwd, source, cleanBaseRef(conv.diff_base_ref)];
  };

  const loadOr404 = (cid: string): Rec => {
    const conv = store.load(cid);
    if (!pyTruthy(conv)) throw new HttpError(404);
    return conv!;
  };

  router.api("GET /api/conversations/{cid}/prs", async (ex) => {
    const conv = loadOr404(ex.params.cid!);
    const cid = String(conv.id);
    const prs = linkedPrList(conv, store.subtree(cid));
    // Spec: Opening Changes also refreshes the owners of the newest few PRs.
    if (queryStr(ex, "refresh") === "1")
      for (const id of new Set([
        cid,
        ...prs.slice(0, 5).map((pr) => pr.agent?.id ?? cid),
      ]))
        deps.prs.refresh(id, "changes_pane_open");
    return { prs };
  });

  router.api(
    "GET /api/conversations/{cid}/diff",
    async (ex) => {
      const conv = loadOr404(ex.params.cid!);
      const pr = queryStr(ex, "pr");
      if (pr !== null) {
        if (!prIdentity(pr))
          throw new HttpError(422, "invalid pull request URL");
        return await deps.git.pullRequestDiff(pr, null, ex.params.cid!);
      }
      const base = queryStr(ex, "base");
      if (base !== null && cleanBaseRef(base) === null)
        throw new HttpError(422, "invalid base ref");
      // The request also waits for Durable to resolve the cwd, before Git.
      const deadline = AbortSignal.timeout(DIFF_REQUEST_TIMEOUT_MS);
      const signal = anyAbortSignal([ex.request.signal, deadline]);
      const remote = deps.remote?.(String(conv.id), signal) ?? null;
      const git = remote?.git ?? deps.git;
      let scope: Awaited<ReturnType<typeof diffScope>> | undefined;
      try {
        scope = await abortable(diffScope(conv, signal, remote), signal);
        const [cwd, source, stored] = scope;
        const result = await abortable(
          git.worktreeDiff(
            cwd,
            base ?? stored,
            source,
            signal,
            queryStr(ex, "untracked") !== "0",
          ),
          signal,
        );
        if (remote?.unavailable()) throw new HttpError(503, UNREACHABLE);
        return result;
      } catch (error) {
        if (error instanceof HttpError) throw error;
        if (remote && (signal.aborted || remote.unavailable()))
          throw new HttpError(503, UNREACHABLE);
        if (deadline.aborted) timingDetail("diff_result", "deadline");
        return unavailableDiff("diff-failed", scope?.[0], scope?.[1]);
      }
    },
    {
      query: {
        base: { type: "str" },
        pr: { type: "str" },
        untracked: { type: "str" },
      },
      longRunning: true,
    },
  );

  router.api("PATCH /api/conversations/{cid}/diff/base", async (ex) => {
    const cid = ex.params.cid!;
    const body = await dictBody(ex);
    const conv = loadOr404(cid);
    if (!("base" in body)) throw new HttpError(422, "base required");
    const raw = body.base;
    if (raw === null || (typeof raw === "string" && !pyStrip(raw)))
      delete conv.diff_base_ref;
    else {
      const ref = cleanBaseRef(raw);
      if (ref === null) throw new HttpError(422, "invalid base ref");
      conv.diff_base_ref = ref;
    }
    await store.save(conv);
    return {
      id: cid,
      diff_base_ref: (conv.diff_base_ref as string | undefined) ?? null,
    };
  });

  router.api(
    "GET /api/conversations/{cid}/diff/files",
    async (ex) => {
      const conv = loadOr404(ex.params.cid!);
      const path = queryStr(ex, "path");
      if (!path) throw new HttpError(422, "path required");
      const pr = queryStr(ex, "pr");
      if (pr !== null) {
        if (!prIdentity(pr))
          throw new HttpError(422, "invalid pull request URL");
        return await deps.git.pullRequestDiff(pr, path, ex.params.cid!);
      }
      const base = queryStr(ex, "base");
      if (base !== null && cleanBaseRef(base) === null)
        throw new HttpError(422, "invalid base ref");
      const signal = anyAbortSignal([
        ex.request.signal,
        AbortSignal.timeout(DIFF_REQUEST_TIMEOUT_MS),
      ]);
      const remote = deps.remote?.(String(conv.id), signal) ?? null;
      // A remote place stops at the deadline; local Git keeps its own limits.
      const bound = <T>(work: Promise<T>) =>
        remote ? abortable(work, signal) : work;
      const [cwd, , stored] = await bound(
        diffScope(conv, remote ? signal : undefined, remote),
      ).catch((error: unknown) => {
        if (remote && !(error instanceof HttpError))
          throw new HttpError(503, UNREACHABLE);
        throw error;
      });
      let result: FileDiff | PullRequestFileDiff | DiffUnavailable;
      try {
        result = await bound(
          (remote?.git ?? deps.git).diffFile(
            cwd,
            path,
            base ?? stored,
            ex.query.contents === true,
            queryStr(ex, "snapshot"),
          ),
        );
      } catch {
        if (remote && signal.aborted) throw new HttpError(503, UNREACHABLE);
        result = { available: false, reason: "diff-failed", path };
      }
      if (remote?.unavailable()) throw new HttpError(503, UNREACHABLE);
      return result;
    },
    {
      query: {
        path: { type: "str" },
        pr: { type: "str" },
        base: { type: "str" },
        contents: { type: "bool", default: false },
        snapshot: { type: "str" },
      },
      longRunning: true,
    },
  );

  router.api(
    "GET /api/conversations/{cid}/diff/candidates",
    async (ex) => {
      const conv = loadOr404(ex.params.cid!);
      const signal = anyAbortSignal([
        ex.request.signal,
        AbortSignal.timeout(CANDIDATE_REQUEST_TIMEOUT_MS),
      ]);
      const remote = deps.remote?.(String(conv.id), signal) ?? null;
      const scope = await abortable(
        diffScope(conv, signal, remote),
        signal,
      ).catch((error: unknown) => {
        if (!signal.aborted) throw error;
        return null;
      });
      if (scope) {
        try {
          return await abortable(
            (remote?.git ?? deps.git).diffCandidates(scope[0], signal),
            signal,
          );
        } catch {}
      }
      if (remote && (signal.aborted || remote.unavailable()))
        throw new HttpError(503, UNREACHABLE);
      return { branches: [], commits: [], tags: [] };
    },
    { longRunning: true },
  );
}
