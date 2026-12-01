// Typed refs select committed work, not a comparison with the working tree.
// Merged work shows its first-parent change; unmerged work stops at main or
// the nearest strict ancestor among 200 recent refs, measured by one bounded
// yielding walk of head's history; an oversized walk counts each with Git.
export interface SelectedWork {
  ref: string;
  headSha: string;
  stop: string | null;
  commits: number;
}

type Git = (
  args: string[],
  limit: number,
) => Promise<{ text: string | null; code: number; truncated: boolean }>;

const WALK_BYTES = 4 * 1024 * 1024;

const YIELD_ROWS = 2048;
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Commits in `tip..head` per tip from a topo-ordered `--parents` walk: one sweep
 * pushes each commit's bitset of reaching tips to its parents, yielding often.
 */
async function distancesFrom(
  text: string,
  tips: readonly string[],
): Promise<{ size: number; distances: Map<string, number> }> {
  const rows = text.split("\n").filter(Boolean);
  const index = new Map<string, number>();
  for (let i = 0; i < rows.length; i++) {
    index.set(rows[i]!.split(" ", 1)[0]!, i);
    if (i % YIELD_ROWS === YIELD_ROWS - 1) await turn();
  }
  const bitOf = new Map<string, number>();
  for (const tip of tips)
    if (index.has(tip) && !bitOf.has(tip)) bitOf.set(tip, bitOf.size);
  const words = Math.ceil(bitOf.size / 32);
  const reach = new Uint32Array(rows.length * words);
  const counts = new Array<number>(bitOf.size).fill(0);
  for (let i = 0; i < rows.length; i++) {
    const [sha, ...parents] = rows[i]!.split(" ");
    const bit = bitOf.get(sha!);
    if (bit !== undefined) reach[i * words + (bit >>> 5)]! |= 1 << (bit & 31);
    for (let w = 0; w < words; w++) {
      let word = reach[i * words + w]!;
      for (const parent of parents) {
        const j = index.get(parent);
        if (j !== undefined) reach[j * words + w]! |= word;
      }
      for (; word; word &= word - 1)
        counts[w * 32 + 31 - Math.clz32(word & -word)]!++;
    }
    if (i % YIELD_ROWS === YIELD_ROWS - 1) await turn();
  }
  const distances = new Map<string, number>();
  for (const [tip, bit] of bitOf)
    distances.set(tip, rows.length - counts[bit]!);
  return { size: rows.length, distances };
}

export async function selectedWork(
  ref: string,
  headSha: string,
  main: [string, string] | null,
  git: Git,
): Promise<{ base: string; work: SelectedWork } | null> {
  const read = async (args: string[], limit = 256) => {
    const out = await git(args, limit);
    return out.code === 0 && !out.truncated ? (out.text?.trim() ?? null) : null;
  };
  const count = async (base: string) => {
    const value = await read(["rev-list", "--count", `${base}..${headSha}`]);
    return value && /^\d+$/u.test(value) ? Number(value) : null;
  };
  const onMain = main
    ? await git(["merge-base", "--is-ancestor", headSha, main[1]], 0)
    : null;
  if (onMain?.code === 0) {
    const parent = await read(["rev-parse", "--verify", `${headSha}^1`]);
    const base =
      parent ?? (await read(["hash-object", "-t", "tree", "--stdin"]));
    return base
      ? { base, work: { ref, headSha, stop: null, commits: 1 } }
      : null;
  }
  let base = main ? await read(["merge-base", headSha, main[1]]) : null;
  let stop = base && main ? main[0] : null;
  const refs = await read(
    [
      "for-each-ref",
      "--sort=-committerdate",
      "--count=200",
      `--merged=${headSha}`,
      "--format=%(objectname)%00%(refname:short)",
      "refs/heads",
      "refs/remotes/origin",
    ],
    128 * 1024,
  );
  const seen = new Set([headSha, ...(base ? [base] : [])]);
  const candidates: [string, string][] = [];
  for (const row of (refs ?? "").split("\n")) {
    const [sha, name] = row.split("\0");
    if (!sha || !name || seen.has(sha)) continue;
    seen.add(sha);
    candidates.push([sha, name]);
  }
  const graph = await read(
    ["rev-list", "--topo-order", "--parents", headSha],
    WALK_BYTES,
  );
  const measured =
    graph === null
      ? null
      : await distancesFrom(graph, [
          ...(base ? [base] : []),
          ...candidates.map(([sha]) => sha),
        ]);
  const distance = async (sha: string) =>
    measured ? (measured.distances.get(sha) ?? null) : await count(sha);
  let commits = base ? await distance(base) : (measured?.size ?? null);
  for (const [sha, name] of candidates) {
    const value = await distance(sha);
    if (value !== null && (commits === null || value < commits)) {
      base = sha;
      stop = name;
      commits = value;
    }
  }
  if (!base) {
    base = await read(["hash-object", "-t", "tree", "--stdin"]);
    if (!measured) {
      const all = await read(["rev-list", "--count", headSha]);
      commits = all && /^\d+$/u.test(all) ? Number(all) : null;
    }
  }
  return base && commits !== null
    ? { base, work: { ref, headSha, stop, commits } }
    : null;
}
