// Shared Artifact state, document checks and pane contracts. Owns per-agent
// lists, the immutable content cache and mounted pane holders. State changes
// ask the pane owner to render; features never import through the pane root.
// App startup supplies content rendering before conversation discovery.
import { ArtifactContentCache } from "./content-cache.js";
import type { ArtifactInfo, ArtifactVersion } from "./model.js";
import { type DocumentChanges } from "recurse/document-view";

export interface ListCache {
  list: ArtifactInfo[];
  fetching: boolean;
  invalidated: boolean;
  pending: Promise<void> | null;
  /** Aborts the list reads in progress. */
  reads: Set<AbortController>;
  loaded: boolean;
  error: string | null;
  /** The Artifact the last read asked for, in case another agent made it. */
  asked?: string | null;
  /** The agent whose Artifact was asked for, when it has no saved version yet. */
  unsaved?: string | null;
  /** How many Artifacts have been asked for. */
  limit: number;
  /** The first page as last read, with how many it left out. */
  newest: string;
  /** Whether the server has older ones than these. */
  more: boolean;
  /** The newest were read again, so the older ones need another read. */
  olderStale: boolean;
  readingOlder: boolean;
  // Retries omitted displayed artifacts without replacing held content.
  selectionStale: boolean;
  // Last settled read time bounds rediscovery of out-of-band changes.
  readAt: number;
}
export interface ArtifactState {
  docStatus?: string;
  switchDoc?: () => Promise<void>;
  switchingDoc?: boolean;
  afterDocRefresh?: () => void;
  editRequested?: boolean;
  compareFrom?: string;
  editor?: {
    readonly dirty: boolean;
    guard(retry: () => void, updating?: boolean): boolean;
    flush(): void;
    applyRemote(
      version: string,
      text: string,
      colors?: ArtifactInfo["slideColors"],
    ): void;
    readonly source?: boolean;
    toggle?(): void;
  };
  agentId: string | null;
  browsing: boolean;
  filter: string;
  selId: string | null;
  // Consumes lifecycle attention once this agent's async list is known.
  restoredArtifactId?: string | null;
  linkedArtifactId?: string;
  linkedSection?: { artifact: string; fragment: string };
  linkedScrollTop?: number;
  linkedLayout?: ResizeObserver;
  linkedDepth?: number;
  linkedVisit?: number;
  returningVersion?: { version: string | null; followCurrent: boolean };
  // Blocks content while history traverses back before opening a new Artifact.
  awaitingHistory?: boolean;
  selectedVersion: string | null;
  selectedPage: string | null;
  shownKey: string | null;
  loadingKey: string | null;
  failedKey: string | null;
  requestSeq: number;
  revalidationSeq: number;
  revalidating: boolean;
  versionsSeq: number;
  versionsId: string | null;
  versions: ArtifactVersion[];
  versionsLoading: boolean;
  versionsError: boolean;
  restoring: boolean;
  restoreSeq: number;
  deleting: boolean;
  deleteSeq: number;
  followCurrent: boolean;
  headVersion: string | null;
  justRestored: boolean;
  notice: string;
  noticeError: boolean;
  contentInfo:
    | (ArtifactInfo & { page?: string; tooLargeToEdit?: boolean })
    | null;
  versionMenuOpen: boolean;
  expandedAutosaves?: Set<string>;
  contentAbort: AbortController | null;
  slideControls?: HTMLElement;
  refreshKey?: number;
  /** Set while the shown document highlights what is new. */
  changes?: DocumentChanges | null;
}
export interface ArtifactEl extends HTMLElement {
  draw: Parameters<NonNullable<import("recurse/plugin").Pane["render"]>>[1];
  controls: HTMLElement;
  _rs: ArtifactState;
  notes: ReturnType<typeof import("recurse/comments").comments>;
  /** Refresh this pane's controls after an action changes its state. */
  renderShell(): void;
  /** Show the selected revision after a list or comment action. */
  showArtifact(): Promise<void>;
}
/** Identifies the page and version a pane shows or is loading. */
export function contentKey(rs: ArtifactState, info: ArtifactInfo): string {
  const version = rs.selectedVersion ?? `current:${info.updated_at}`;
  const page = rs.selectedPage === info.entry ? null : rs.selectedPage;
  return `${rs.agentId}\n${info.id}\n${version}\n${page || ""}`;
}
type ArtifactContentRenderer = (
  pane: ArtifactEl,
  info: ArtifactInfo,
  content: string | null,
  changes: { changes: DocumentChanges; previous: string } | null,
) => Promise<boolean>;
export let renderArtifactContent: ArtifactContentRenderer;
export function configureArtifactRendering(
  render: ArtifactContentRenderer,
): void {
  renderArtifactContent = render;
}
export function setNotice(
  pane: ArtifactEl,
  text: string,
  error: boolean,
): void {
  // Invariant: artifact-shell is wholly owned by Lit. Mutating its rendered
  // notice node destroys Lit's ChildPart markers and makes the next poll crash
  // while patching missing siblings; update state and let the single owner
  // render.
  pane._rs.notice = text;
  pane._rs.noticeError = error;
  pane.renderShell();
}
export const ARTIFACTS_PANE_ID = "report";
export const caches = new Map<string, ListCache>();
// Immutable version/current-revision keys prevent repeat content requests.
export const contentCache = new ArtifactContentCache();
export const artifactMount: { current: ArtifactEl | null } = {
  current: null,
};
