// Owner and v1 changes share model admission, title ordering and tree operations.
import { Value } from "typebox/value";
import { apiSchema } from "../shared/api_v1_schema";
import { checkLimits, takeBack } from "../permissions";
import type { AgentTree } from "../agents/agent_tree";
import type { ConversationsRoutesDeps } from "./conversations";
import { agentMarked, isOwner, callerAgent } from "./request_auth";
import {
  HttpError,
  jsonResponse,
  sendReply,
  type Exchange,
  type ApiExchange,
} from "./router";
import {
  requireMessagesAll,
  traceMove,
  callerPermissions,
} from "./permission_checks";
import { isValueError, errorName } from "./conversation_request";
import { cleanTitle } from "../title_text";
import { cleanTitleOrder } from "../agents/storage";
import { TreeLifecycleBusy, type LeaseToken } from "../agents/lifecycle";
import type { MoveResult } from "../agents/agent_tree";
import { EFFORT_LEVEL_RANGE, isEffortLevel } from "../shared/effort_levels";
import { pyTruthy } from "../agents/runtime";
import type { Config } from "../config";
import type { PermissionRecord } from "../permissions";
type Rec = Record<string, unknown>;
/** The named set the owner picked for a new agent; null for the default. */
export async function ownerPermissions(
  config: Pick<Config, "permissions" | "pluginSwitches" | "paths" | "env">,
  name: unknown,
): Promise<PermissionRecord | null> {
  if (name === undefined || name === null) return null;
  if (typeof name !== "string" || !name)
    throw new HttpError(422, "permissions must name a permission set");
  await config.permissions.refresh();
  try {
    const record = await config.permissions.resolve({ name });
    await checkLimits(config, record.set);
    return record;
  } catch (error) {
    if (isValueError(error)) throw new HttpError(422, (error as Error).message);
    throw error;
  }
}

export function agentChanges(deps: ConversationsRoutesDeps) {
  const { store } = deps;
  const userSelectedFileModel = (ex: Exchange, model: unknown): boolean => {
    const fileModel =
      typeof model === "string" && deps.config.isFileProviderModel(model);
    if (fileModel && (!isOwner(ex) || agentMarked(ex)))
      throw new HttpError(
        403,
        "Choose file-defined models through an effort level saved in Settings",
      );
    return fileModel;
  };

  const agentHeader = (ex: Exchange): string | null => {
    if (typeof ex.state.backend_agent === "string")
      return ex.state.backend_agent;
    return callerAgent(ex);
  };

  const changeModel = async (
    ex: Exchange,
    cid: string,
    body: Rec,
    invalidModel = 409,
  ) => {
    // Invariant: Record the next model/effort choice; the next admitted message
    // consumes it and a running turn keeps its launched model.
    if (typeof store.metadataSnapshot(cid, ["side_of"])?.side_of === "string")
      throw new HttpError(409, "a side conversation uses its parent's model");
    const userSelectedModel = userSelectedFileModel(ex, body.model);
    const level = body.level ?? null;
    let model = body.model ?? null;
    let effort = body.effort ?? null;
    if (level !== null) {
      if (!isEffortLevel(level))
        throw new HttpError(422, `level must be ${EFFORT_LEVEL_RANGE}`);
      if (model === null) {
        let reasoning: string;
        try {
          [model, reasoning] = deps.config.resolveEffortLevel(level);
        } catch (error) {
          if (!isValueError(error)) throw error;
          throw new HttpError(422, (error as Error).message);
        }

        if (effort === null) effort = reasoning;
      }
    }
    if (typeof model !== "string" || !model)
      throw new HttpError(422, "model required");
    if (effort !== null && (typeof effort !== "string" || !effort))
      throw new HttpError(422, "effort must be a non-empty string");
    const conv = store.load(cid, { withPending: false, fields: ["backend"] });
    if (conv === null) throw new HttpError(404, "conversation not found");
    const applied = await deps.configActions.requestModelChange(
      cid,
      model,
      effort as string | null,
      level as number | null,
      userSelectedModel,
    );
    if (applied === null) throw new HttpError(invalidModel, "unknown model");
    return {
      id: cid,
      model: applied.model,
      effort: applied.effort,
      level: applied.level,
      pending_model: applied.pending_model,
      backend: conv.backend,
    };
  };
  function requireReviewSwitch() {
    if (deps.durable?.reviewDisabled)
      throw new HttpError(409, "Safety review is off in Settings → Plugins");
  }
  const safety = async (
    ex: ApiExchange<"POST /api/conversations/{cid}/safety"> | null,
    cid: string,
    body: Rec,
  ) => {
    // Invariant: Durable commits the per-action review state before queuing its
    // notice; the next tool call follows the owner's setting. Refused until
    // startup has migrated the records it rewrites.
    if (ex) deps.requireActionReady();
    requireReviewSwitch();
    const off = body.off;
    if (typeof off !== "boolean")
      throw new HttpError(422, "off must be a boolean");
    if (!store.convRowExists(cid)) throw new HttpError(404);
    const safety = (conv: Rec) => ({
      id: cid,
      safety_off: pyTruthy(conv.safety_off),
      safety_off_active: pyTruthy(conv.safety_off_active),
      safety_rev: typeof conv.safety_rev === "number" ? conv.safety_rev : null,
    });
    let conv: Rec;
    try {
      // Invariant: The reply does not wait for the notice; its run starts
      // once the notice is admitted.
      [conv] = (await deps.nodes
        .node(cid)
        .setSafety(off, () => deps.delivery.requestRun(cid))) as [Rec];
    } catch (error) {
      if (errorName(error) === "KeyError")
        throw new HttpError(404, "conversation not found");
      if (!isValueError(error)) throw error;
      // Invariant: A refused request still reports the current state, so the
      // browser shows the server's state rather than its previous one.
      const current = store.load(cid)
        ? deps.nodes.node(cid).safetyState()
        : null;
      if (!current) throw new HttpError(409, (error as Error).message);
      if (!ex) {
        if ((error as { superseded?: boolean }).superseded)
          return safety(current);
        throw new HttpError(409, (error as Error).message);
      }
      return sendReply(
        ex,
        { error: (error as Error).message, ...safety(current) },
        (data) => jsonResponse(data, 409),
      );
    }
    return safety(conv);
  };
  const rename = (cid: string, body: Rec) => {
    if (!store.convRowExists(cid)) throw new HttpError(404);
    const cleaned = cleanTitle(body.title ?? "");
    if (!cleaned) throw new HttpError(422, "title required");
    const order = cleanTitleOrder(body.title_order);
    const applied = deps.nodes.node(cid).renameTitle(cleaned, order);
    if (applied === null) {
      if (!store.convRowExists(cid)) throw new HttpError(404);
      throw new HttpError(422, "title required");
    }
    return { id: cid, ...applied };
  };
  const control = async (
    ex: Exchange,
    cid: string,
    body: Rec,
    token?: LeaseToken,
  ) => {
    if (agentMarked(ex))
      throw new HttpError(403, "only the instance owner can change Take over");
    const takenOver = body.taken_over;
    if (typeof takenOver !== "boolean")
      throw new HttpError(422, "taken_over must be a boolean");
    let conv: Rec;
    try {
      conv = await deps.create.setTakenOver(cid, takenOver, token);
    } catch (error) {
      if (error instanceof TreeLifecycleBusy)
        throw new HttpError(
          503,
          "Take-over change is busy. Try again shortly.",
        );
      if (errorName(error) === "KeyError")
        throw new HttpError(404, "conversation not found");
      if (isValueError(error))
        throw new HttpError(409, (error as Error).message);
      throw error;
    }
    return { id: cid, taken_over: pyTruthy(conv.taken_over) };
  };
  const move = async (
    ex: Exchange,
    cid: string,
    body: Rec,
    token?: LeaseToken,
  ) => {
    requireMessagesAll(
      ex,
      (id) => store.load(id, { withPending: false }),
      "moving agents",
    );
    if (!store.convRowExists(cid)) throw new HttpError(404);
    const parent = body.parent;
    if (parent !== null && (typeof parent !== "string" || !parent))
      throw new HttpError(422, "parent must be an agent id or null");
    let result: MoveResult;
    try {
      result = await deps.tree.requestReparent(cid, parent, {
        by: agentHeader(ex),
        token,
      });
    } catch (error) {
      if (error instanceof TreeLifecycleBusy)
        throw new HttpError(503, "Agent move is busy. Try again shortly.");
      throw error;
    }
    if (!result.ok) throw new HttpError(409, result.error ?? undefined);
    if (result.moved === true)
      traceMove(
        ex,
        (id) => store.load(id, { withPending: false }),
        cid,
        parent as string | null,
      );
    return result;
  };
  const patch = async (
    ex: Exchange,
    id: string,
    body: Rec,
    agentTree: Pick<
      AgentTree,
      "withAgentPatch" | "changePermissions" | "reparentError"
    >,
  ) => {
    const load = (id: string) => store.load(id, { withPending: false });
    if (
      !Value.Check(apiSchema.routes["PATCH /api/v1/agents/{id}"].request, body)
    )
      throw new HttpError(422, "invalid agent changes");
    const {
      title,
      model,
      effort,
      parent,
      permissions,
      taken_over,
      safety_review,
    } = body;
    if (safety_review !== undefined) requireReviewSwitch();
    if (title !== undefined && !cleanTitle(title))
      throw new HttpError(422, "title required");
    if (model !== undefined && effort !== undefined)
      throw new HttpError(422, "choose model or effort, not both");

    const set =
      typeof permissions === "string"
        ? await ownerPermissions(deps.config, permissions)
        : null;
    return agentTree.withAgentPatch(id, async (token) => {
      const conv = load(id);
      if (!conv) throw new HttpError(404, "agent not found");
      if (conv.reap_deferred)
        throw new HttpError(409, "agent is being deleted");
      if (parent !== undefined) {
        requireMessagesAll(ex, load, "moving agents");
        if (parent !== null && !load(parent))
          throw new HttpError(404, "parent agent not found");
        const reason = agentTree.reparentError(id, parent);
        if (reason) throw new HttpError(422, reason);
      }
      if (taken_over && !(parent === undefined ? conv.parent : parent))
        throw new HttpError(422, "only a subagent can be taken over");
      // Model admission is the last validation and records nothing on refusal.
      if (model !== undefined || effort !== undefined) {
        const limit = callerPermissions(ex, load)?.record.set.subagents;
        if (
          limit === "none" ||
          (limit?.maxEffort !== undefined &&
            (effort === undefined || effort > limit.maxEffort))
        )
          throw new HttpError(403, "model or effort exceeds your permissions");
        await changeModel(ex, id, { model, level: effort }, 422);
      }
      if (parent !== undefined) await move(ex, id, { parent }, token);
      if (title !== undefined) rename(id, { title });
      if (taken_over !== undefined)
        await control(ex, id, { taken_over }, token);
      if (set) await agentTree.changePermissions(id, set, false, token);
      else if (permissions && typeof permissions !== "string") {
        const { field, entry } = permissions.remove;
        await agentTree.changePermissions(
          id,
          (current) => takeBack(current, field, entry),
          false,
          token,
        );
      }
      if (safety_review !== undefined)
        await safety(null, id, { off: !safety_review });
      return { id };
    });
  };
  return {
    patch,
    userSelectedFileModel,
    agentHeader,
    model: changeModel,
    safety,
    rename,
    control,
    move,
  };
}
