// Shared API v1 Agent projection for agent reads and sidebar snapshots.
import type { Agent } from "../api_v1_schema";
import { liveTags } from "./tags";

export function agentStatus(raw: unknown): Agent["status"] {
  return raw === "interrupting"
    ? "stopping"
    : raw === "waiting"
      ? "idle"
      : raw === "idle" ||
          raw === "running" ||
          raw === "interrupted" ||
          raw === "error" ||
          raw === "deleting"
        ? raw
        : "unknown";
}

export function agent(
  row: Readonly<Record<string, unknown>>,
  shells: readonly { mode: string; left?: string }[],
  queued: number,
): Agent {
  const awaited = shells.filter((shell) => !shell.left);
  return {
    id: String(row.id),
    parent: typeof row.parent === "string" ? row.parent : null,
    title: String(row.title),
    status: agentStatus(row.status),
    status_reason:
      typeof row.status_reason === "string" ? row.status_reason : null,
    queued: (typeof row.queued === "number" ? row.queued : 0) + queued,
    background_shells: awaited.filter((s) => s.mode === "background").length,
    monitor_shells: awaited.filter((s) => s.mode === "monitor").length,
    taken_over: row.taken_over === true,
    ...(typeof row.side_of === "string" ? { side_of: row.side_of } : {}),
    workdir: typeof row.workdir === "string" ? row.workdir : null,
    ...(typeof row.machine === "string" && row.machine !== "local"
      ? { environment: row.machine }
      : {}),
    updated: typeof row.updated === "number" ? row.updated : 0,
    tags: liveTags(row.tags, Date.now() / 1000),
    operator_message_at:
      typeof row.operator_message_at === "number"
        ? row.operator_message_at
        : null,
    replied_at: typeof row.replied_at === "number" ? row.replied_at : null,
    permissions: permissionsOf(row.permissions),
  };
}

/** The stored set's name and whether it was narrowed; permissive when absent. */
function permissionsOf(value: unknown): Agent["permissions"] {
  const stored = value as { name?: unknown; narrowed?: unknown } | undefined;
  return {
    name: typeof stored?.name === "string" ? stored.name : "permissive",
    narrowed: Array.isArray(stored?.narrowed) && stored.narrowed.length > 0,
  };
}
