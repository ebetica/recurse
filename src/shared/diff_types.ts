// The Changes pane replies: a worktree or pull-request diff summary, one
// file's patch, and the base-ref candidates.

export interface SelectedWork {
  ref: string;
  headSha: string;
  stop: string | null;
  commits: number;
}

export interface PrValue {
  number: number;
  title: string;
  url: string;
  baseRefName?: string;
  /** OPEN, MERGED or CLOSED, as `gh pr list` reports it. */
  state: string;
  /** Its status checks in one word; null when it has none. */
  checks: "pass" | "fail" | "pending" | null;
  /** When it was opened, in epoch seconds; only from `pullRequest`. */
  createdAt?: number;
}

export interface DiffFile {
  path: string;
  additions: number | null;
  deletions: number | null;
  status: string;
}

export interface DiffState {
  available: boolean;
  reason: string | null;
  /** A sentence to show instead of the generic unavailable text. */
  detail?: string;
  base: string | null;
  baseSha: string | null;
  baseSource: string | null;
  /** The base label used when no ref is typed. */
  defaultBase: string | null;
  selectedWork?: SelectedWork | null;
  headSha: string | null;
  branch: string | null;
  cwd: string | null;
  cwdSource: string;
  stat: string;
  diff: string;
  truncated: boolean;
  files: DiffFile[];
  moreFiles: number;
  untracked: string[];
  untrackedTruncated: boolean;
  currentPr: PrValue | null;
  version: string | null;
}

export interface DiffUnavailable {
  available: false;
  reason: string;
  path?: string | null;
}

export interface PullRequestDiff {
  available: true;
  truncated: boolean;
  body: string | null;
  files: { path: string; additions: number; deletions: number }[];
  moreFiles: number;
  target: {
    kind: "pr";
    id: string;
    number: number;
    url: string;
    repoIdentity: string;
  };
  version: string;
}

export interface PullRequestFileDiff {
  available: true;
  path: string;
  patch: string;
  truncated: boolean;
}

export interface FileDiff {
  available: true;
  reason: null;
  path: string;
  patch: string;
  truncated: boolean;
  base: string | null;
  baseSha: string;
  baseSource: string;
  cwd: string;
  oldContent?: string | null;
  newContent?: string | null;
  contentsTruncated?: boolean;
  contentsBinary?: boolean;
}

export interface DiffCandidates {
  branches: string[];
  commits: string[];
  tags: string[];
}
