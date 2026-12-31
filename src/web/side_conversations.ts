// Create read-only Durable forks at the parent's current point, off-tree.
// Commit before replying; an optional question is the first message.
// Keep at most MAX_SIDES, deleting oldest even if running; refuse during clear.
// Promotion to a subagent only starts its durable job (202) or says why not.
import { jsonDictBody } from "./request";
import { agentMarked } from "./request_auth";
import {
  HttpError,
  jsonResponse,
  sendReply,
  type Exchange,
  type Router,
} from "./router";

type Rec = Record<string, unknown>;

const MAX_SIDES = 20;
const SIDE_QUESTION_MAX_CHARS = 20_000;

interface SideRoutesDeps {
  requireActionReady(): void;
  load(cid: string): Rec | null;
  all(): Rec[];
  owns(conv: Rec): boolean;
  /** A clear is pending: its rotation would retire a new fork. */
  clearing(cid: string): boolean;
  create(parent: string): Promise<Rec>;
  /** Open the side conversation, which forks its parent. */
  fork(cid: string): Promise<void>;
  reap(cid: string): Promise<unknown>;
  deliver(cid: string, content: string, ex: Exchange): Promise<string>;
  /** Start promoting an idle side conversation; null, or why it cannot. */
  promote(cid: string): Promise<string | null>;
  log(event: string, fields: Rec): void;
}

export function registerSideRoutes(router: Router, deps: SideRoutesDeps) {
  const side = async (ex: Exchange, parent: string, body: Rec) => {
    deps.requireActionReady();
    const conv = deps.load(parent);
    if (conv === null) throw new HttpError(404);
    if (
      !deps.owns(conv) ||
      typeof conv.side_of === "string" ||
      conv.reap_deferred ||
      deps.clearing(parent)
    )
      throw new HttpError(
        409,
        "this conversation cannot have side conversations",
      );
    const question = body.question ?? "";
    if (typeof question !== "string")
      throw new HttpError(422, "question must be text");
    if ([...question].length > SIDE_QUESTION_MAX_CHARS)
      throw new HttpError(413, "question too long");
    let side: Rec;
    try {
      side = await deps.create(parent);
    } catch (error) {
      throw new HttpError(
        422,
        error instanceof Error ? error.message : "refused",
      );
    }
    const cid = String(side.id);
    try {
      await deps.fork(cid);
    } catch (error) {
      await deps.reap(cid).catch(() => undefined);
      throw new HttpError(
        409,
        error instanceof Error ? error.message : "the fork failed",
      );
    }
    const sides = deps
      .all()
      .filter((row) => row.side_of === parent && !row.reap_deferred)
      .sort((a, b) => Number(a.created ?? 0) - Number(b.created ?? 0));
    for (const old of sides.slice(0, Math.max(0, sides.length - MAX_SIDES)))
      if (old.id !== cid)
        await deps.reap(String(old.id)).catch((error: unknown) =>
          deps.log("side_conversation_cap_reap_failed", {
            cid: old.id,
            error: String(error),
          }),
        );
    const text = question.trim();
    const message = text ? await deps.deliver(cid, text, ex) : null;
    return { id: cid, message_id: message };
  };
  router.api("POST /api/conversations/{cid}/side", async (ex) =>
    sendReply(
      ex,
      await side(ex, ex.params.cid!, await jsonDictBody(ex)),
      (data) => jsonResponse(data, 201),
    ),
  );

  const promote = async (ex: Exchange, cid: string) => {
    // Invariant: Only the owner grants a side conversation full tools.
    if (agentMarked(ex))
      throw new HttpError(
        403,
        "only the instance owner can promote a side conversation",
      );
    deps.requireActionReady();
    const conv = deps.load(cid);
    if (conv === null) throw new HttpError(404);
    const parent = conv.side_of;
    if (
      typeof parent !== "string" ||
      conv.reap_deferred ||
      deps.load(parent)?.reap_deferred ||
      deps.clearing(parent)
    )
      throw new HttpError(409, "this conversation cannot be promoted");
    const refused = await deps.promote(cid);
    if (refused !== null) throw new HttpError(409, refused);
    return { id: cid, promoting: true as const };
  };
  router.api("POST /api/conversations/{cid}/promote", async (ex) => {
    await jsonDictBody(ex);
    return sendReply(ex, await promote(ex, ex.params.cid!), (data) =>
      jsonResponse(data, 202),
    );
  });
  return { side, promote };
}
