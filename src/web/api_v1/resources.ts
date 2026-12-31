// File and shell routes share the agent's visibility and tool permissions.
import type { Config } from "../../config";
import type { DurableHost } from "../../agents/durable/host";
import {
  sandboxOn,
  allowsEnvironment,
  allowsTool,
  currentPermissions,
  refusal,
} from "../../permissions";
import type { callerPermissions, readableBy } from "../permission_checks";
import { HttpError, type Exchange } from "../router";

export interface Resources {
  durable: DurableHost;
  config: Config;
  caller(ex: Exchange): ReturnType<typeof callerPermissions>;
  readable(ex: Exchange): ReturnType<typeof readableBy>;
  load(id: string): Record<string, unknown> | null;
  requireReady(): void;
  launcherOf(label: string): string | undefined;
}

export function resource(deps: Resources, ex: Exchange, tool: string) {
  deps.requireReady();
  const id = ex.params.id!;
  const row = deps.load(id);
  if (!row || row.status === "deleting" || deps.readable(ex)?.(id) === false)
    throw new HttpError(404, "agent not found");
  const caller = deps.caller(ex);
  const label = deps.durable.currentEnvironment(id);
  const check = (record: ReturnType<typeof currentPermissions>) => {
    if (
      !allowsTool(record.set, tool) ||
      !allowsEnvironment(record.set, label, deps.launcherOf(label))
    )
      throw new HttpError(
        403,
        refusal(record, `${tool} is not allowed on ${label}`),
      );
  };
  if (caller) {
    check(caller.now);
    if (
      caller.id !== id &&
      (tool === "bash" || tool === "write") &&
      (sandboxOn(deps.config) || Object.keys(caller.now.set).length)
    )
      throw new HttpError(
        403,
        "a limited agent cannot run commands or write files as another agent",
      );
  }
  if (tool === "bash" && ex.request.method === "POST")
    check(currentPermissions(row));
  return { id, label, row, caller };
}
