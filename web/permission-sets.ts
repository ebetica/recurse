// The named permission sets and the default for new agents, read once per
// page and replaced whenever Settings saves; listeners repaint on change.
import { can } from "./access.js";
import { call } from "./api.js";

export type { PermissionSet, PermissionSets } from "../src/shared/api/index.js";
import type { PermissionSets } from "../src/shared/api/index.js";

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
  loading ??= call("GET /api/settings/permissions")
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
