// Route enforcement of agents' permission sets. Every check attributes the
// request through callerAgent (the agent token), the one place that names the calling agent.
// The owner and remote backends carry no local set and are not limited.
// Family/tree messages also limit reads: other agents look missing (readableBy).
import type { Config } from "../config";
import { LOCAL_ENVIRONMENT } from "../shared/environment_label";
import { isEffortLevel } from "../shared/effort_levels";
import {
  checkLimits,
  allowsEnvironment,
  createPermissions,
  currentPermissions,
  placementRefusal,
  refusal,
  storedPermissions,
  withinReach,
  type PermissionRecord,
  type PermissionRequest,
  PermissionRefused,
  type Created,
  type CreateStep,
  type Requested,
  CUSTOM,
  PERMISSIONS_TRACE,
} from "../permissions";
import { modelStep } from "../utils";

import { callerAgent } from "./request_auth";
import { HttpError, type Exchange } from "./router";

type Load = (cid: string) => Record<string, unknown> | null;

/**
 * The calling agent, its stored set, which an agent it creates or revives gets
 * at most, and what it may do now; null when the owner calls.
 */
export function callerPermissions(
  ex: Exchange,
  load: Load,
): { id: string; record: PermissionRecord; now: PermissionRecord } | null {
  // Invariant (R8): only the agent's own token names the caller, never a header.
  const id = callerAgent(ex);
  if (id === null) return null;
  const conv = load(id);
  if (conv === null)
    throw new HttpError(403, "the calling agent is unavailable");
  return {
    id,
    record: storedPermissions(conv.permissions),
    now: currentPermissions(conv),
  };
}

const parentIn = (load: Load) => (cid: string) => {
  const parent = load(cid)?.parent;
  return typeof parent === "string" ? parent : null;
};

/**
 * The agents the caller may read, or null when it reads every agent: the
 * owner, remote backends and callers whose messages level is all.
 */
export function readableBy(
  ex: Exchange,
  load: Load,
): ((cid: string) => boolean) | null {
  const caller = callerPermissions(ex, load);
  const level = caller?.now.set.messages;
  if (caller === null || level === undefined || level === "all") return null;
  const parentOf = parentIn(load);
  return (cid) => withinReach(level, caller.id, cid, parentOf);
}

/** Refuse a message, stop, clear or compact outside the caller's messages level. */
export function requireActReach(
  ex: Exchange,
  target: string,
  load: Load,
): void {
  const caller = callerPermissions(ex, load);
  if (caller === null) return;
  const level = caller.now.set.messages;
  if (!withinReach(level, caller.id, target, parentIn(load)))
    throw new HttpError(
      403,
      refusal(caller.now, `messages limited to ${level}`),
    );
}

/** Refuse a remote message, move or revive unless messages is all. */
export function requireMessagesAll(
  ex: Exchange,
  load: Load,
  action: string,
): void {
  const caller = callerPermissions(ex, load);
  const level = caller?.now.set.messages;
  if (caller !== null && level !== undefined && level !== "all")
    throw new HttpError(
      403,
      refusal(caller.now, `${action} needs messages: all (yours: ${level})`),
    );
}

/** Read --permissions / --permissions-json from a create body, removing them. */
function permissionRequest(body: Record<string, unknown>): PermissionRequest {
  const { permissions, permissions_json: json } = body;
  delete body.permissions;
  delete body.permissions_json;
  if (permissions !== undefined && json !== undefined)
    throw new HttpError(422, "pass either permissions or permissions_json");
  if (permissions !== undefined) {
    if (typeof permissions !== "string" || !permissions)
      throw new HttpError(422, "permissions must name a permission set");
    return { name: permissions };
  }
  return json === undefined ? {} : { json };
}

/**
 * Resolve and narrow the new agent's set from a spawn body into the body's
 * grant. `creator` (an API key's root) bounds the child when no agent token does.
 */
export async function spawnPermissions(
  ex: Exchange,
  body: Record<string, unknown>,
  config: Pick<Config, "permissions" | "pluginSwitches" | "paths" | "env">,
  load: Load,
  defaultEnvironment: string,
  creator: string | null = null,
  launcherOf: (label: string) => string | undefined = () => undefined,
): Promise<{ permissions: string; narrowed: string[] | null }> {
  const sets = config.permissions;
  const request = permissionRequest(body);
  const creatorConv = creator === null ? null : load(creator);
  if (creator !== null && creatorConv === null)
    throw new HttpError(403, "the creating agent is unavailable");
  const caller =
    creator === null
      ? callerPermissions(ex, load)
      : { id: creator, record: storedPermissions(creatorConv!.permissions) };
  const level = caller === null ? null : load(caller.id)?.level;
  const limit = caller?.record.set.subagents;
  // Invariant: a model choice would bypass maxEffort, so a capped caller picks an effort.
  if (
    limit !== undefined &&
    limit !== "none" &&
    limit.maxEffort !== undefined &&
    body.model != null
  )
    throw new HttpError(
      403,
      refusal(
        caller!.record,
        `subagents limited to maxEffort ${limit.maxEffort}; choose an effort, not a model`,
      ),
    );
  await sets.refresh();
  // Invariant: a remote backend's agent is capped by this instance's default.
  let remoteCap: PermissionRecord | null = null;
  if (ex.state.backend_agent != null)
    try {
      remoteCap = await sets.resolve({});
    } catch (error) {
      throw new HttpError(422, (error as Error).message);
    }
  let created: Created;
  try {
    created = await createPermissions(
      sets,
      request,
      caller?.record ?? remoteCap,
      isEffortLevel(body.effort) ? body.effort : null,
      isEffortLevel(level) ? level : null,
    );
    await checkLimits(config, created.record.set);
  } catch (error) {
    if (error instanceof PermissionRefused)
      throw new HttpError(403, error.message);
    if (error instanceof Error && error.name === "ValueError")
      throw new HttpError(422, error.message);
    throw error;
  }
  // Refused here too, so the caller sees it rather than a failed spawn.
  const source =
    body.workdir !== undefined && body.sibling === true
      ? body.creator
      : body.parent;
  const inherited = typeof source === "string" ? load(source) : null;
  const environment =
    body.environment ?? (inherited ? inherited.machine : defaultEnvironment);
  const placed =
    typeof environment === "string" ? environment : LOCAL_ENVIRONMENT;
  if (!allowsEnvironment(created.record.set, placed, launcherOf(placed)))
    throw new HttpError(403, placementRefusal(created.record, placed));
  // Invariant: a worktree is on the caller's environment, named by the tunnel
  // that carried the call; a direct call may also place it on home, as before.
  const from = ex.state.from_environment;
  const allowed =
    typeof from === "string"
      ? placed === from
      : placed === LOCAL_ENVIRONMENT || placed === defaultEnvironment;
  if (body.workdir !== undefined && !allowed)
    throw new HttpError(
      422,
      `create the worktree on ${placed} (chdir there) or omit --environment`,
    );
  // A queued worktree cannot follow its creator to another environment.
  if (body.workdir !== undefined) body.environment = placed;
  if (created.effort !== null) body.effort = created.effort;
  body.permission_grant = created.record;
  if (caller !== null)
    body.permission_request = {
      creator: caller.id,
      set: created.requestedSet,
    } satisfies Requested;
  // The model has no remote actor: a remote create is the owner's with the capped set.
  const step: CreateStep = {
    caller: caller?.id ?? null,
    request:
      "json" in request || remoteCap !== null
        ? CUSTOM
        : caller !== null && !("name" in request)
          ? "default"
          : created.requested,
    ...(remoteCap !== null
      ? { custom: created.record.set }
      : "json" in request && { custom: created.requestedSet }),
    effort: isEffortLevel(body.effort)
      ? body.effort
      : isEffortLevel(level)
        ? level
        : null,
  };
  body.permission_step = step;
  return { permissions: created.record.name, narrowed: created.warning };
}

/**
 * Refuse a proxied remote change the caller's set doesn't allow: creates need
 * remote subagents; changes other than uploads need messages: all.
 */
export function requireRemotePermission(
  ex: Exchange,
  method: string,
  path: string,
  load: Load,
): void {
  if (method === "GET" || method === "HEAD") {
    // A spawn outcome is keyed by the caller's own unguessable spawn id.
    if (!/^conversations\/[^/]+\/spawn-outcome$/.test(path))
      requireMessagesAll(ex, load, "reading remote agents");
    return;
  }
  if (
    method === "POST" &&
    /^(?:attachments|attachment-drafts)(?:\/|$)/.test(path)
  )
    return;
  if (
    /^(?:conversations\/[^/]+\/deliver|v1\/agents\/[^/]+\/messages)$/.test(path)
  )
    return requireMessagesAll(ex, load, "messaging remote agents");
  if (/^conversations\/(?:revive|[^/]+\/reparent)$/.test(path))
    return requireMessagesAll(ex, load, "moving or reviving remote agents");
  if (method !== "POST" || !/^conversations(?:\/spawn)?$/.test(path))
    return requireMessagesAll(ex, load, "acting on remote agents");
  const caller = callerPermissions(ex, load);
  const limit = caller?.record.set.subagents;
  if (caller !== null && (limit === "none" || limit?.remote === false))
    throw new HttpError(
      403,
      refusal(
        caller.record,
        limit === "none" ? "subagents none" : "remote subagents not allowed",
      ),
    );
}

/** Admit a message from the calling agent within its reach, and record it. */
export function traceMessage(ex: Exchange, target: string, load: Load): void {
  requireActReach(ex, target, load);
  const sender = callerPermissions(ex, load)?.id;
  if (sender !== undefined && sender !== target)
    modelStep("Permissions", "Message", PERMISSIONS_TRACE, {
      params: [sender, target],
    });
}

/** Record an admitted delete request: actor (null: the owner), agent. */
export function traceDelete(ex: Exchange, target: string, load: Load): void {
  modelStep("Permissions", "Delete", PERMISSIONS_TRACE, {
    params: [callerPermissions(ex, load)?.id ?? null, target],
  });
}

/** Record an admitted move: actor (null: the owner), agent, new parent. */
export function traceMove(
  ex: Exchange,
  load: Load,
  cid: string,
  parent: string | null,
): void {
  modelStep("Permissions", "Move", PERMISSIONS_TRACE, {
    params: [callerPermissions(ex, load)?.id ?? null, cid, parent],
  });
}
