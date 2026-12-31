// The named permission sets and the default for new agents, read once per
// page and replaced whenever Settings saves; listeners repaint on change.
import { can } from "./access.js";
import { call, PAGE_READ } from "./api.js";

export type { PermissionSet, PermissionSets } from "../src/shared/api/index.js";
import type { PermissionSet, PermissionSets } from "../src/shared/api/index.js";

const CHANGED = "recurse:permission-sets";
let current: PermissionSets | null = null;
let loading: Promise<PermissionSets | null> | null = null;

/** The last read; null until the first read finishes. */
export function knownPermissionSets(): PermissionSets | null {
  return current;
}

/** Read the sets once; later calls share the read or its result. */
export function permissionSets(): Promise<PermissionSets | null> {
  if (current || !can("operate")) return Promise.resolve(current);
  loading ??= call("GET /api/settings/permissions", {}, PAGE_READ)
    .then(async (response) => (response.ok ? await response.json() : null))
    .catch(() => null)
    .then((sets) => {
      loading = null;
      if (sets) rememberPermissionSets(sets);
      return sets;
    });
  return loading;
}

export function rememberPermissionSets(sets: PermissionSets): void {
  current = sets;
  window.dispatchEvent(new Event(CHANGED));
}

export function onPermissionSetsChange(listener: () => void): void {
  window.addEventListener(CHANGED, listener);
}

export const SETTINGS: [string, string][] = [
  ["read", "View settings"],
  ["appearance", "Name, icon and themes"],
  ["share", "Share links"],
  ["sidebar", "Sidebar script (runs in your browser)"],
  ["remotes", "Add remotes"],
  ["levels", "Effort levels"],
  ["permissions", "Permission sets"],
  ["environments", "Environments"],
];

/** Whether it starts subagents, which settings it changes and what its commands
 * may use, in words. */
export function otherLimits(set: PermissionSet): string[] {
  const limit = set.subagents;
  const subagents =
    limit === "none"
      ? "No subagents"
      : [
          limit?.maxEffort
            ? `Subagents up to effort ${limit.maxEffort}`
            : "Subagents",
          limit?.remote === false ? "this Recurse only" : "",
        ]
          .filter(Boolean)
          .join(", ");
  const settings = set.settings
    ? `Settings: ${set.settings.map((entry) => (SETTINGS.find(([key]) => key === entry) ?? ["", entry])[1].toLowerCase()).join(", ") || "none"}`
    : "";
  const { memory, processes, cores, websites } = set;
  const most = [
    memory && `${memory} of memory`,
    processes && `${processes} processes`,
    cores && `${cores} ${cores === 1 ? "core" : "cores"}`,
  ].filter(Boolean);
  return [
    subagents,
    settings,
    websites && !websites.length && "Commands open no websites",
    most.length && `Each command: up to ${most.join(", ")}`,
  ].filter((text) => typeof text === "string" && text !== "") as string[];
}
