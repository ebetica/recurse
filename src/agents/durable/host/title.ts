// Name a new conversation from its first user message in the background.
// Close and deletion abort the naming task and wait for it to settle.
import { AbortScope, withTimeout } from "../../../utils/tasks";
import { WARNING } from "../../../observability/runtime_logging";
import { Type as T } from "typebox";
import { point } from "../../../shared/extension_points";
import type { DurableHost } from "./host.ts";
import type { Opened } from "./open.ts";

const chosenTitle = point("agent.title", (title) => title, {
  schema: T.String(),
});

/** Start naming `cid` unless titles are off or naming already runs. */
export function startTitle(
  host: DurableHost,
  cid: string,
  opened: Opened,
  message: string,
): void {
  const { deps } = host;
  if (!deps.titleSettings || !deps.applyTitle || host.titleTasks.has(cid))
    return;
  const scope = new AbortScope(AbortSignal.timeout(15000));
  const done = (async () => {
    const { nameConversation } = await import("../conversation_title");
    await nameConversation({
      cid,
      conversation: opened.conversation,
      models: await host.models(),
      message,
      settings: () => deps.titleSettings!(),
      signal: scope.signal,
      log: (event, fields) => deps.log(event, { cid, ...fields }),
      apply: async (title) => {
        const chosen = await withTimeout(
          async () => chosenTitle(title, { id: cid, message }),
          10_000,
          scope.signal,
        ).catch(() => title);
        if (!host.closing && !host.deleting(cid)) deps.applyTitle!(cid, chosen);
      },
    });
  })()
    .catch((error: unknown) => {
      deps.log(
        "conversation_title_failed",
        {
          cid,
          cause: scope.signal.aborted
            ? "cancelled_or_timed_out"
            : "naming_request_failed",
          error: String(error),
        },
        WARNING,
      );
    })
    .finally(() => {
      scope.dispose();
      host.titleTasks.delete(cid);
    });
  host.titleTasks.set(cid, { scope, done });
}
