// The same conversation-owned process groups as bash, without a model turn.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { maskFailureFields } from "../../tool_projection";
import { jsonDictBody } from "../request";
import { HttpError, type Router } from "../router";
import { resource, type Resources } from "./resources";
import { v1 } from "./agents";

interface Shell {
  id: string;
  mode: "background" | "monitor";
  command: string;
  elapsed_seconds: number;
}
export function shellSummary({ id, mode, command, elapsed_seconds }: Shell) {
  return { id, mode, command, elapsed_seconds };
}
export function registerShells(
  router: Router,
  deps: Resources,
  shells: (id: string) => { items: (Shell & { pid: number })[] },
) {
  router.api(
    "GET /api/v1/agents/{id}/shells",
    v1(async (ex) => {
      const { id } = resource(deps, ex, "bash");
      return {
        shells: shells(id)
          .items.filter((shell) => shell.pid !== 0)
          .map(shellSummary),
      };
    }),
  );
  router.api(
    "POST /api/v1/agents/{id}/shells",
    v1(async (ex) => {
      const { command } = await jsonDictBody(ex);
      if (
        typeof command !== "string" ||
        !command.trim() ||
        command.includes("\0")
      )
        throw new HttpError(422, "command must be nonempty text");
      const { id, row } = resource(deps, ex, "bash");
      if (row.side_of)
        throw new HttpError(403, "a side conversation cannot start a shell");
      const opened = await deps.durable.open(id);
      const result = await opened.shells
        .command(opened.conversation, opened.harness, command)
        .catch((error: unknown) => {
          throw new HttpError(
            503,
            error instanceof Error
              ? maskFailureFields(error.message)
              : "The agent’s environment is unavailable",
          );
        });
      if ("error" in result)
        throw new HttpError(
          result.error === "live-cap"
            ? 429
            : result.error === "spawn"
              ? 422
              : 503,
          maskFailureFields(result.detail),
        );
      return result;
    }),
    { longRunning: true },
  );
  router.api(
    "GET /api/v1/agents/{id}/shells/{shell}",
    v1(async (ex) => {
      const { id } = resource(deps, ex, "bash");
      const opened = await deps.durable.owners.get(id)?.current;
      const found = await opened?.shells.output(id, ex.params.shell!);
      if (!found) throw new HttpError(404, "shell not found");
      return found;
    }),
  );
  router.api(
    "DELETE /api/v1/agents/{id}/shells/{shell}",
    v1(async (ex) => {
      const { id } = resource(deps, ex, "bash");
      const opened = await deps.durable.owners.get(id)?.current;
      if (!opened) throw new HttpError(404, "shell not found");
      const { stopConversationShells } =
        await import("../../extensions/core/shells");
      const stopped = await stopConversationShells(
        opened.harness,
        opened.conversation.id,
        BACKGROUND_CONTEXT,
        undefined,
        ex.params.shell!,
      );
      if (stopped.pending.length)
        throw new HttpError(
          409,
          "could not confirm the whole process group stopped",
        );
      if (!stopped.stopped) throw new HttpError(404, "shell not found");
      return { ok: true as const };
    }),
    { longRunning: true },
  );
}
