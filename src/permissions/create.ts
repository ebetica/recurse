// The set a new agent gets. The creator is the agent making the call, never
// the tree parent, so --sibling and top-level creation by an agent are capped.
import type { PermissionRequest, PermissionSets } from "./definitions";
import {
  droppedParts,
  meet,
  narrowingWarning,
  refusal,
  sameSet as same,
  type PermissionRecord,
  type PermissionSet,
} from "./sets";

export class PermissionRefused extends Error {
  override name = "PermissionRefused";
}

export interface Requested {
  creator: string;
  set: PermissionSet;
}

export interface Created {
  record: PermissionRecord;
  /** The effort the child runs at, lowered to the creator's maxEffort. */
  effort: number | null;
  /** The warning lines when a request was narrowed; null otherwise. */
  warning: string[] | null;
  /** The resolved request: its name and set. */
  requested: string;
  requestedSet: PermissionSet;
}

/**
 * Resolve `request` (the default when empty) and narrow it by `creator`'s set;
 * a null creator is the user, who may give any set.
 */
export async function createPermissions(
  sets: PermissionSets,
  request: PermissionRequest,
  creator: PermissionRecord | null,
  effort: number | null,
  creatorLevel: number | null,
): Promise<Created> {
  const asked = await sets.resolve(request);
  if (creator === null)
    return {
      record: { name: asked.name, set: asked.set },
      effort,
      warning: null,
      requested: asked.name,
      requestedSet: asked.set,
    };
  const limit = creator.set.subagents;
  if (limit === "none")
    throw new PermissionRefused(refusal(creator, "subagents none"));
  const explicit = Object.keys(request).length > 0;
  const set = meet(creator.set, asked.set);
  const dropped = explicit ? droppedParts(asked.set, creator.set) : [];
  let childEffort = effort;
  const max = limit?.maxEffort;
  if (max !== undefined && (effort ?? creatorLevel ?? Infinity) > max) {
    if (effort !== null)
      dropped.push(`effort: ${effort} (yours: maxEffort ${max})`);
    childEffort = max;
  }
  // The creator's folders come along with a set that lists none.
  const extra = set.folders && !asked.set.folders;
  const name =
    (explicit && !extra) || same(set, asked.set)
      ? asked.name
      : same(set, creator.set)
        ? creator.name
        : "custom";
  return {
    record: {
      name,
      set,
      ...(dropped.length && { narrowed: dropped }),
    },
    effort: childEffort,
    warning: dropped.length
      ? narrowingWarning(name, creator.name, dropped)
      : null,
    requested: asked.name,
    requestedSet: asked.set,
  };
}
