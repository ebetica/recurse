// Who an agent may message, from its level and the tree as it stands now.
// An agent limited to family or tree messages also reads only these agents
// (web/permission_checks.ts readableBy).
import type { MessageLevel } from "./sets";

const MAX_DEPTH = 1000;

function ancestors(
  cid: string,
  parentOf: (cid: string) => string | null,
): string[] {
  const chain = [cid];
  for (let up = parentOf(cid); up !== null && chain.length < MAX_DEPTH; ) {
    if (chain.includes(up)) break;
    chain.push(up);
    up = parentOf(up);
  }
  return chain;
}

/** Whether `sender` may message `target` at `level` in the current tree. */
export function withinReach(
  level: MessageLevel | undefined,
  sender: string,
  target: string,
  parentOf: (cid: string) => string | null,
): boolean {
  if (level === undefined || level === "all") return true;
  const up = ancestors(sender, parentOf);
  const down = ancestors(target, parentOf);
  if (level === "tree") return up.at(-1) === down.at(-1);
  return up.includes(target) || down.includes(sender);
}
