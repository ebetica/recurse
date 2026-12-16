// Published-pane attention and automatic Files opening. Artifacts only notify;
// first discovery baselines existing artifacts silently, and attention survives
// navigation in one record per live conversation.
import { isTextEditorTarget } from "../../src/shared/keyboard_target.js";
import type { PaneContext, PaneDef } from "../types.js";

type ArtifactGeneration = string | null | undefined;
type AutoOpenAnnouncement = "opened" | "available" | null;

export interface ArtifactAutoOpenObservation {
  agentId: string;
  // undefined: loading/error/unknown; null: known empty; string: known nonempty
  generation: ArtifactGeneration;
  artifactsPaneOpen: boolean;
  otherPaneOpen: boolean;
  typing: boolean;
  modalOpen: boolean;
  unsentComments: boolean;
  mobileKeyboardOpen: boolean;
  // Phone panes require explicit opening; discovery never covers conversation.
  mobile: boolean;
}

interface ArtifactAutoOpenDecision {
  open: boolean;
  badged: boolean;
  announcement: AutoOpenAnnouncement;
}

const decision = (
  open: boolean,
  badged: boolean,
  announcement: AutoOpenAnnouncement = null,
): ArtifactAutoOpenDecision => ({
  open,
  badged,
  announcement,
});

export function artifactGeneration(
  artifacts: readonly {
    id: string;
    version: string | null;
    updated_at: string;
  }[],
): string | null {
  if (!artifacts.length) return null;
  return JSON.stringify(
    artifacts
      .map((item) => [item.id, item.version || item.updated_at] as const)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}

export class ArtifactPaneAutoOpenPolicy {
  private agentId: string | null = null;
  private generation: string | null = null;
  private generationKnown = false;
  private handled = false;
  private badged = false;
  private deliberatePaneChoice = false;
  private readonly visits = new Map<
    string,
    {
      generation: string | null;
      generationKnown: boolean;
      handled: boolean;
      badged: boolean;
    }
  >();

  constructor(private readonly notifyOnly = false) {}

  retainAgents(agentIds: ReadonlySet<string>): void {
    for (const id of this.visits.keys())
      if (!agentIds.has(id)) this.visits.delete(id);
    if (this.agentId && !agentIds.has(this.agentId)) this.agentId = null;
  }

  beginVisit(agentId: string): void {
    if (this.agentId === agentId) return;
    if (this.notifyOnly && this.agentId)
      this.visits.set(this.agentId, {
        generation: this.generation,
        generationKnown: this.generationKnown,
        handled: this.handled,
        badged: this.badged,
      });
    const prior = this.visits.get(agentId);
    this.agentId = agentId;
    this.generation = prior?.generation ?? null;
    this.generationKnown = prior?.generationKnown ?? false;
    this.handled = prior?.handled ?? false;
    this.badged = prior?.badged ?? false;
    this.deliberatePaneChoice = false;
  }

  noteArtifactsOpened(agentId: string): void {
    if (agentId !== this.agentId) return;
    this.badged = false;
    if (this.generationKnown && this.generation !== null) this.handled = true;
  }

  noteUserPaneChoice(agentId: string): void {
    if (agentId !== this.agentId) return;
    this.deliberatePaneChoice = true;
    if (this.notifyOnly) return;
    this.badged = false;
    if (this.generationKnown && this.generation !== null) this.handled = true;
  }

  observe(input: ArtifactAutoOpenObservation): ArtifactAutoOpenDecision {
    if (this.agentId === null) this.beginVisit(input.agentId);
    // Invariant: An old request can finish after navigation. It may populate
    // its own cache, but it must never affect the newly selected conversation's
    // pane state.
    if (input.agentId !== this.agentId) return decision(false, false);

    if (input.generation === undefined) return decision(false, this.badged);
    if (input.generation === null) {
      this.generation = null;
      this.generationKnown = true;
      this.handled = false;
      this.badged = false;
      return decision(false, false);
    }

    const baseline = this.notifyOnly && !this.generationKnown;
    const changed =
      !this.generationKnown || input.generation !== this.generation;
    if (changed) {
      this.generation = input.generation;
      this.generationKnown = true;
      this.handled = baseline;
      this.badged = false;
    }

    if (input.artifactsPaneOpen) {
      this.handled = true;
      this.badged = false;
      return decision(false, false);
    }
    if (this.handled) return decision(false, this.badged);

    if (this.deliberatePaneChoice || input.otherPaneOpen) {
      const announce = !this.badged ? "available" : null;
      this.badged = true;
      return decision(false, true, announce);
    }

    // Invariant: Artifact discovery only notifies; phone panes also require
    // explicit opening because they cover the conversation.
    if (this.notifyOnly || input.mobile) {
      const announce = !this.badged ? "available" : null;
      this.badged = true;
      return decision(false, true, announce);
    }

    const blocked =
      input.typing ||
      input.modalOpen ||
      input.unsentComments ||
      input.mobileKeyboardOpen;
    if (blocked) {
      const announce = !this.badged ? "available" : null;
      this.badged = true;
      return decision(false, true, announce);
    }

    // Invariant: A transiently blocked desktop generation remains eligible once
    // its guard clears; every other generation is consumed on this edge and
    // never reopens.
    this.handled = true;
    this.badged = false;
    return decision(true, false, "opened");
  }
}

export const ARTIFACTS_PANE_ID = "report";
const FILES_PANE_ID = "files";

export function createPublishedPaneAttention({
  state,
  inputEl,
  pendingCommentCount,
  isMobile,
  announcerEl,
  invalidate,
}: {
  state: Pick<typeof import("../state.js").state, "selectedId" | "nodes">;
  inputEl: HTMLTextAreaElement;
  pendingCommentCount: () => number;
  isMobile: () => boolean;
  announcerEl: HTMLElement | null;
  invalidate: () => void;
}) {
  const artifactAutoOpen = new ArtifactPaneAutoOpenPolicy(true);
  window.addEventListener("recurse:tree-authoritative", () => {
    artifactAutoOpen.retainAgents(new Set(Object.keys(state.nodes)));
  });
  // The same policy opens Files for a file a settled turn published.
  const filesAutoOpen = new ArtifactPaneAutoOpenPolicy();
  let artifactsAttention = false;
  let announcementTimer = 0;

  function artifactAutoOpenGuards(): Pick<
    ArtifactAutoOpenObservation,
    "typing" | "modalOpen" | "unsentComments" | "mobileKeyboardOpen" | "mobile"
  > {
    const active = document.activeElement;
    const textEntry = isTextEditorTarget(active);
    const mobile = isMobile();
    // Invariant: Avoid viewport layout flush on desktop or focused input;
    // neither needs a visual keyboard check.
    const visualKeyboard =
      mobile &&
      !textEntry &&
      !!window.visualViewport &&
      window.innerHeight - window.visualViewport.height > 120;
    return {
      typing: textEntry || !!inputEl.value,
      modalOpen:
        Array.from(document.getElementsByTagName("dialog")).some(
          (dialog) => dialog.open,
        ) ||
        ["settings-overlay", "prompt-overlay", "pane-menu"].some((id) =>
          document.getElementById(id)?.classList.contains("on"),
        ) ||
        !!document.getElementById("sidebar")?.classList.contains("open"),
      unsentComments: pendingCommentCount() > 0,
      mobileKeyboardOpen: mobile && (textEntry || visualKeyboard),
      mobile,
    };
  }

  function clearArtifactAnnouncement(): void {
    clearTimeout(announcementTimer);
    announcementTimer = 0;
    if (announcerEl) announcerEl.textContent = "";
  }

  function announceArtifacts(
    kind: "opened" | "available",
    title = "Artifacts",
  ): void {
    clearArtifactAnnouncement();
    const agentId = state.selectedId;
    announcementTimer = setTimeout(() => {
      announcementTimer = 0;
      if (state.selectedId !== agentId) return;
      if (announcerEl)
        announcerEl.textContent =
          kind === "opened" ? `${title} opened.` : `${title} available.`;
    }, 0) as unknown as number;
  }

  function paneAttention(pane: PaneDef): boolean {
    if (pane.id === ARTIFACTS_PANE_ID) return artifactsAttention;
    try {
      return !!pane.attention?.();
    } catch {
      return false;
    }
  }

  function clear(): void {
    clearArtifactAnnouncement();
    if (artifactsAttention) {
      artifactsAttention = false;
      invalidate();
    }
  }

  function beginVisit(agentId: string): void {
    artifactAutoOpen.beginVisit(agentId);
    filesAutoOpen.beginVisit(agentId);
  }

  function noteChoice(agentId: string, openedId?: string): void {
    if (openedId === ARTIFACTS_PANE_ID)
      artifactAutoOpen.noteArtifactsOpened(agentId);
    else artifactAutoOpen.noteUserPaneChoice(agentId);
    if (openedId === FILES_PANE_ID) filesAutoOpen.noteArtifactsOpened(agentId);
    else filesAutoOpen.noteUserPaneChoice(agentId);
  }

  function observe(
    ctx: PaneContext,
    registry: readonly PaneDef[],
    open: ReadonlySet<string>,
    availIds: ReadonlySet<string>,
  ): string | null {
    for (const [id, policy] of [
      [ARTIFACTS_PANE_ID, artifactAutoOpen],
      [FILES_PANE_ID, filesAutoOpen],
    ] as const) {
      const pane = registry.find((p) => p.id === id);
      let generation: string | null | undefined;
      try {
        generation = pane?.autoOpenGeneration?.(ctx);
      } catch {
        generation = undefined;
      }
      const result = policy.observe({
        agentId: ctx.agentId,
        generation,
        artifactsPaneOpen: open.has(id),
        otherPaneOpen: isMobile() && [...open].some((other) => other !== id),
        ...artifactAutoOpenGuards(),
      });
      if (id === ARTIFACTS_PANE_ID) {
        if (artifactsAttention !== result.badged) {
          artifactsAttention = result.badged;
          invalidate();
        }
        if (result.announcement) announceArtifacts(result.announcement);
      } else if (result.open && pane && availIds.has(id)) {
        pane.autoOpened?.(ctx);
        announceArtifacts("opened", "Files");
        return id;
      }
    }
    return null;
  }

  return { beginVisit, noteChoice, clear, paneAttention, observe };
}
