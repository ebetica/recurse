// Snapshot sends; persist before clearing and retry under the browser lock.
// Boot sends wait for selection; create drafts once; own attachments/input.
// Keep permanent failures for explicit retry.
import { point } from "../src/shared/extension_points/index.js";
import { askToConfirm } from "./confirm-dialog.js";
import { hasCommentSends } from "./comments/index.js";
import { treeOf } from "./backends/tree.js";
import { backendFor } from "./backends/backend.js";
import { LEGACY_EFFORT_MAX_LEVEL } from "../src/shared/effort_levels.js";
import {
  conversationId,
  parseConversationId,
} from "./backends/conversation-id/index.js";
import { currentUiOwnerId, state, DRAFT, LAST_AGENT_KEY } from "./state.js";
import { sharedTrees } from "./shared-trees.js";
import { $, inputEl, sendEl } from "./dom.js";
import { can } from "./access.js";
import {
  initComposerCommands,
  commandOwnsStatus,
  releaseCommandStatus,
  submitTypedCommand,
} from "./composer-commands.js";
import {
  linkedMessage,
  newAgentId,
  newClientMessageId,
} from "./composer/send.js";
import { sweepBytes } from "./waiting-files.js";
import { modelStep } from "./model-step/index.js";
import {
  savedSend,
  savedSends,
  persistSend,
  forgetSend,
  withSendLock,
  outboxReady,
  type SavedSend,
} from "./composer/outbox.js";
import {
  activateComposerControl,
  activeComposerOwnerId,
  activeComposerStopPreparation,
  armPreparedComposerStop,
  autosize,
  consumeComposerStopHold,
  disarmComposerStop,
  pendingSavedRecovery,
  setPendingSavedRecovery,
} from "./composer/index.js";

import { navigate } from "./navigation/index.js";
import "./navigation-steps.js";
import { bootAgentLink } from "./agent-history.js";
import { renderDraft, renderColdOutbox } from "./conversation/chrome.js";
import { unavailableReason } from "./conversation/index.js";
import { poll, waitForInitialAuthoritativeRead } from "./polling/index.js";
import {
  addOptimisticPending,
  pinUserSend,
  paint,
} from "./conversation/thread.js";
import {
  deliverQueuedUserMessage,
  startUserSend,
} from "./conversation/user-send.js";
import { newestCommittedOffset } from "./row-thread-state/index.js";
import {
  clearStopForNewTurn,
  prepareStopTarget,
  requestStop,
} from "./conversation/stop.js";
import { adoptDraftSkills, refreshSkillAutocomplete } from "./skills.js";
import {
  conversationCreationBody,
  conversationIdLease,
} from "./attachment-flow.js";
import {
  abandonStagedAttachments,
  awaitsAgent,
  followSent,
  hasAnyStagedAttachments,
  hasStagedAttachments,
  moveToAgent,
  recoverableStagedAttachments,
  refreshAttachmentSendState,
  releaseSent,
  restoreStagedAttachments,
  returnToComposer,
  setAttachmentInputBlocked,
  storedAttachment,
  takeAttachmentsForSend,
  transferStagedAttachmentOwner,
  type StagedAttachment,
} from "./attachments.js";
import {
  creatingSaved,
  filesKept,
  filesReady,
  forgetCreating,
  keepFiles,
  rememberCreating,
  sendFile,
  takeCreating,
  uploadMessageFiles,
} from "./file-sends.js";
import { requestUiRefresh } from "./ui-events.js";
import {
  parseAuthRecovery,
  resolveAuthRecoveryOwner,
  serializeAuthRecovery,
  type AuthRecovery,
} from "./connection/send-recovery.js";
import { closeComposerAutocomplete } from "./composer/autocomplete.js";
import "./composer/file-finder.js";
import {
  conversationUiState,
  newDraftUiOwnerId,
} from "./conversation-ui-state/store.js";
import {
  clearComposerOwner,
  composerHasVolatileWork,
  noteComposerInput,
  restoreComposerValue,
  returnComposerText,
  snapshotComposerOwner,
  switchComposerOwner,
} from "./composer/view-state.js";
import type { Draft, DraftCreator } from "./types.js";
import { snapshotNewSubagentDefaults } from "./settings/draft-defaults/index.js";
import { newAgentSettings } from "./sidebar/script.js";

interface DraftSpec {
  parent: string | null;
  backendLabel?: string;
  tags?: string[];
  level?: number;
}

export interface SendJob {
  draft: boolean;
  convId: string | null;
  content: string;
  attachmentIds: string[];
  // Files still to upload; the message is never delivered while it has them.
  files?: StagedAttachment[];
  // A first message as it was typed: what a reload puts back in the box.
  typed?: { text: string; files: StagedAttachment[] };
  uploading?: boolean;
  // Its files have been uploaded; it keeps its place in the chat.
  waited?: boolean;
  // Retrying a job id replays its admitted ack, never a second send.
  clientId: string;
  // The id of the agent a first message creates; a repeat finds the same one.
  agentId?: string;
  created?: number;
  persisted?: boolean;
  retry: number;
  timer: number;
  inFlight: boolean;
  locked?: boolean;
  failed: boolean;
  waitingForSelection?: boolean;
  error?: string;
  waitFor?: DraftCreator;
  parent?: string | null;
  backendLabel?: string;
  model?: string | null;
  effort?: string | null;
  level?: number | null;
  tags?: string[];
  permissions?: string;
  machine?: string;
  attachmentDraft?: string | null;
  muted?: boolean;
  messageId?: string;
  sinceOffset?: number;
  steered?: boolean;
  convIdReady?: Promise<string>;
  resolveConvId?: (id: string) => void;
}

const draftSettingKeys = [
  "parent",
  "backendLabel",
  "model",
  "effort",
  "level",
  "tags",
  "permissions",
  "machine",
  "attachmentDraft",
  "muted",
] as const;
type DraftSettingKey = (typeof draftSettingKeys)[number];

function pickDraftSettings<T extends Pick<SendJob, DraftSettingKey>>(
  source: T,
) {
  return Object.fromEntries(
    draftSettingKeys.map((key) => [key, source[key]]),
  ) as Pick<T, DraftSettingKey>;
}

const createSettings = (draft: Draft): string =>
  JSON.stringify({ ...pickDraftSettings(draft), attachmentDraft: undefined });

/** The agent an earlier try may have made, if it would have these settings. */
const earlierAgent = ({ earlier, ...draft }: Draft): string | undefined =>
  earlier?.settings === createSettings(draft) ? earlier.agentId : undefined;

// Empty the typed composer after its content has been snapshotted into a send
// job. Attachments are cleared separately so the send path can transfer them
// without issuing the best-effort DELETE used for abandonment.
function clearComposer(ownerId = currentUiOwnerId()): void {
  clearComposerOwner(ownerId);
  closeComposerAutocomplete();
  autosize();
  refreshAttachmentSendState();
}

// Independent jobs own snapshotted targets/text, retries and visible failures.
const statusEl = $<HTMLButtonElement>("#send-status")!;
let jobs: SendJob[] = [];
const AUTH_RECOVERY_KEY = "recurse.authRecovery.v1";
let pendingRecoveredAttachmentOwners: string[] = [];

// Explicitly leaving for login is the one navigation that cannot keep in-memory
// work alive. Snapshot it into this tab's sessionStorage first; after login the
// composer and failed-send queue are rebuilt without auto-sending anything.
export function preserveUnsentForLogin(): boolean {
  // Invariant: Hidden saved-agent drafts are safe only after their session-tier
  // flush. Refuse destructive login when storage is denied/quota-limited or an
  // over-bound legacy/programmatic value exists only in this tab.
  if (
    conversationUiState.hasUnpersistedComposerWork() ||
    composerHasVolatileWork()
  )
    return false;
  if (!hasUnsentComposerWork()) return true;
  // Invariant: Local files/unresolved owners cannot survive reload.
  // Non-idempotent mutations may commit ambiguously; refuse login until settled
  // rather than losing, leaking or blindly replaying uploads.
  const staged = recoverableStagedAttachments();
  const creating = jobs.find((job) => job.files && !job.persisted);
  // This one is already saved for the reload, if it is all there is to keep.
  if (creating?.failed && creatingSaved(creating) && filesKept(creating))
    return jobs.length === 1 && !inputEl.value && staged?.length === 0;
  // Saved messages with files stay in the outbox instead.
  const kept = jobs.filter((job) => !(job.files && job.persisted));
  if (staged === null || kept.some((job) => job.inFlight || job.files))
    return false;
  const recovery: AuthRecovery = {
    version: 1,
    owner: state.draft ? null : currentUiOwnerId(),
    input: inputEl.value,
    selectionStart: inputEl.selectionStart ?? inputEl.value.length,
    selectionEnd: inputEl.selectionEnd ?? inputEl.value.length,
    attachments: staged,
    draft: state.draft
      ? {
          ...pickDraftSettings(state.draft),
          agentId: earlierAgent(state.draft),
          creatorIndex: state.draft.creator
            ? kept.indexOf(state.draft.creator as SendJob)
            : -1,
        }
      : null,
    jobs: kept.map((job) => ({
      // Invariant: A creator can leave jobs before its follower copies the id.
      // Resolve via the retained creator object so login cannot restore a null
      // target.
      draft: job.draft,
      convId: job.convId || job.waitFor?.convId || null,
      content: job.content,
      attachmentIds: job.attachmentIds,
      clientId: job.clientId,
      agentId: job.agentId,
      ...pickDraftSettings(job),
      waitForIndex: job.waitFor ? kept.indexOf(job.waitFor as SendJob) : -1,
    })),
  };
  const raw = serializeAuthRecovery(recovery);
  if (!raw) return false;
  try {
    sessionStorage.setItem(AUTH_RECOVERY_KEY, raw);
    return true;
  } catch {
    return false;
  }
}

function restoreAfterLogin(): void {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(AUTH_RECOVERY_KEY);
    sessionStorage.removeItem(AUTH_RECOVERY_KEY);
    // Always taken: what was kept for login includes it.
    const creating = takeCreating();
    raw ??= creating;
  } catch {
    return;
  }
  const recovery = parseAuthRecovery(raw);
  if (!recovery) return;
  pendingRecoveredAttachmentOwners = [
    ...new Set(
      recovery.attachments
        .filter((item) => item.owner.kind === "owner")
        .map((item) => item.owner.id),
    ),
  ];

  const restored = recovery.jobs.map((saved): SendJob => {
    const creatorLease = saved.draft ? conversationIdLease(saved.convId) : null;
    return {
      draft: saved.draft,
      convId: saved.convId,
      content: saved.content,
      attachmentIds: saved.attachmentIds || [],
      // Invariant: A payload predating the idempotency key restores with a
      // fresh one; validated saves always carry the original job's id.
      clientId: saved.clientId ?? newClientMessageId(),
      agentId: saved.agentId,
      ...pickDraftSettings(saved),
      level: typeof saved.level === "number" ? saved.level : null,
      convIdReady: creatorLease?.convIdReady,
      resolveConvId: creatorLease?.resolveConvId,
      retry: 0,
      timer: 0,
      inFlight: false,
      failed: true,
      error: "Message kept through login — Retry now",
    };
  });
  recovery.jobs.forEach((saved, index) => {
    if (saved.waitForIndex >= 0 && saved.waitForIndex < restored.length)
      restored[index].waitFor = restored[saved.waitForIndex];
  });
  jobs.push(...restored);
  const uiStateId = newDraftUiOwnerId();
  const restoreInput = (
    ownerId: Parameters<typeof restoreStagedAttachments>[1],
  ) => {
    restoreStagedAttachments(
      recovery.attachments.map((item) => ({
        ...item,
        uiOwnerId: item.uiOwnerId || uiStateId,
      })),
      ownerId,
    );
    restoreComposerValue(uiStateId, {
      text: recovery.input,
      selectionStart: recovery.selectionStart ?? recovery.input.length,
      selectionEnd: recovery.selectionEnd ?? recovery.input.length,
    });
  };
  if (recovery.draft) {
    const saved = recovery.draft;
    const creator =
      saved.creatorIndex >= 0 ? restored[saved.creatorIndex] : undefined;
    const draft: Draft = {
      ...pickDraftSettings(saved),
      parent: typeof saved.parent === "string" ? saved.parent : null,
      uiStateId,
      model: typeof saved.model === "string" ? saved.model : null,
      effort: typeof saved.effort === "string" ? saved.effort : undefined,
      level: typeof saved.level === "number" ? saved.level : null,
      attachmentDraft:
        typeof saved.attachmentDraft === "string"
          ? saved.attachmentDraft
          : undefined,
      muted: typeof saved.muted === "boolean" ? saved.muted : undefined,
      creator,
      pending: restored
        .filter((job) => job === creator || job.waitFor === creator)
        .map((job) => ({ role: "user", content: job.content })),
    };
    if (saved.agentId)
      draft.earlier = {
        agentId: saved.agentId,
        settings: createSettings(draft),
      };
    restoreInput((item) =>
      item.uiOwnerId.startsWith("draft:")
        ? uiStateId
        : item.owner.kind === "owner"
          ? item.owner.id
          : uiStateId,
    );
    // Invariant: This runs while composer.ts evaluates, before app.ts finishes
    // importing; composer.ts imports navigation-steps.js to install it first.
    navigate({ kind: "draft", draft, recovered: true });
    if (recovery.files)
      void returnToComposer(
        recovery.files.map((file) => storedAttachment(file, "")),
      );
  } else {
    // Invariant: Recovered saved-agent work stays visible but unsendable until
    // the first tree validates its exact owner; old-generation payloads may
    // require attachment/LAST_AGENT hints.
    let owner = recovery.owner;
    if (!owner) {
      if (pendingRecoveredAttachmentOwners.length === 1)
        owner = pendingRecoveredAttachmentOwners[0];
      if (!owner)
        try {
          owner = localStorage.getItem(LAST_AGENT_KEY);
        } catch {}
    }
    setPendingSavedRecovery({ owner, uiStateId });
    switchComposerOwner(uiStateId);
    restoreInput((item) =>
      item.owner.kind === "owner" && item.owner.id !== owner
        ? item.owner.id
        : uiStateId,
    );
    setAttachmentInputBlocked(true);
  }
  autosize();
  refreshAttachmentSendState();
  renderSendStatus();
}

// A published frontend must not navigate over browser-only work. Generation
// recovery leaves one explicit retry visible until the user sends/cancels the
// draft, attachments finish/clear, and resilient jobs land.
export function hasUnsentComposerWork(): boolean {
  return (
    !!inputEl.value ||
    hasCommentSends() ||
    hasAnyStagedAttachments() ||
    jobs.length > 0 ||
    !!state.draft ||
    conversationUiState.hasUnpersistedComposerWork() ||
    composerHasVolatileWork()
  );
}

function setSendStatus(msg: string, kind?: string): void {
  statusEl.textContent = msg || "";
  statusEl.className = msg ? "show " + (kind || "") : "";
  statusEl.disabled = kind !== "error";
}

function selectedSendJobs(): SendJob[] {
  const creator = state.draft?.creator;
  if (state.selectedId === DRAFT)
    return creator
      ? jobs.filter((job) => job === creator || job.waitFor === creator)
      : [];
  return jobs.filter(
    (job) => (job.convId ?? job.waitFor?.convId) === state.selectedId,
  );
}

function sendBackend(job: SendJob) {
  return backendFor(
    job.convId ||
      (job.backendLabel
        ? conversationId(job.backendLabel, DRAFT)
        : job.parent || ""),
  );
}

function renderSendStatus(): void {
  // Invariant: A real send owns the shared status surface from here; a late
  // response from an earlier command must not overwrite its retry/error state.
  const selected = selectedSendJobs();
  if (!selected.length && commandOwnsStatus()) return;
  releaseCommandStatus();
  const failed = selected.filter((j) => j.failed);
  const retrying = selected.filter((j) => !j.failed && j.retry > 0);
  if (failed.length) {
    const detail = failed.find((j) => j.error)?.error;
    setSendStatus(
      detail ||
        `couldn't send ${failed.length} message${failed.length > 1 ? "s" : ""} — Retry now`,
      "error",
    );
  } else if (retrying.length) {
    if (
      sendBackend(retrying[0]!).connectionHealth.snapshot().phase === "offline"
    )
      setSendStatus(
        "offline — will send when the connection returns",
        "pending",
      );
    else setSendStatus(`reconnecting… (${retrying.length} pending)`, "pending");
  } else if (selected.some((job) => job.waitingForSelection)) {
    setSendStatus("Waiting for this agent to load…", "pending");
  } else if (!selected.length && state.draft?.refusal) {
    setSendStatus(state.draft.refusal, "command-error");
  } else {
    setSendStatus("", "");
  }
}
statusEl.onclick = () => {
  if (pendingSavedRecovery) return;
  if (!statusEl.classList.contains("error")) return;
  const selected = selectedSendJobs();
  for (const j of selected)
    if (j.failed) {
      j.failed = false;
      j.error = "";
      j.retry = 0;
      const convId = j.convId;
      const resend = () => {
        if (!j.persisted || !convId) return;
        const saved = savedSend(j.clientId);
        if (saved) persistSend({ ...saved, failed: false, error: "" });
        modelStep("ConversationRun", "Resend", convId, {
          params: [j.clientId],
        });
      };
      if (j.files && convId)
        // Another tab may be replacing the message with its uploaded form.
        void withSendLock(convId, async () => resend()).then(
          () => runJob(j),
          () => failJob(j, "Couldn't retry this message. — Retry now"),
        );
      else {
        resend();
        runJob(j);
      }
    }
  renderSendStatus();
  const retrying = selected.filter((j) => !j.failed && j.inFlight).length;
  if (retrying) setSendStatus(`Retrying… (${retrying} pending)`, "pending");
};

initComposerCommands({ setStatus: setSendStatus, clearComposer });

function newJob(
  fields: Omit<SendJob, "clientId" | "retry" | "timer" | "inFlight" | "failed">,
): SendJob {
  return {
    ...fields,
    clientId: newClientMessageId(),
    retry: 0,
    timer: 0,
    inFlight: false,
    failed: false,
  };
}

/** Let a reload put a first message, and any typed after it, in the box. */
function keepFirstMessage(job: SendJob): void {
  if (!job.typed) return;
  // Text alone never replaces an earlier message with files.
  if (
    !job.typed.files.length &&
    jobs.some(
      (other) =>
        other !== job && other.typed?.files.length && creatingSaved(other),
    )
  )
    return;
  const later = jobs.filter(({ waitFor }) => waitFor === job);
  rememberCreating(
    job,
    [job.typed.text, ...later.map(({ content }) => content)]
      .filter(Boolean)
      .join("\n\n"),
    job.typed.files,
    pickDraftSettings(job),
  );
}

const textToSend = point("composer.send", (text) => text);

export function send(): void {
  if (pendingSavedRecovery || unavailableReason(state.selectedId)) return;
  if (submitTypedCommand()) return;
  const composerOwner = currentUiOwnerId();
  const typed = inputEl.value.trim();
  const staged = takeAttachmentsForSend(false);
  if ((!typed && !staged.length) || awaitsAgent(staged)) return;
  const text = textToSend(typed, state.selectedId);
  if (text === null || (!text && !staged.length)) return;
  const files = staged.some((file) => file.status !== "ready")
    ? staged
    : undefined;
  const { content, attachmentIds } = files
    ? { content: text, attachmentIds: [] }
    : linkedMessage(text, staged);
  let job: SendJob;
  if (state.draft) {
    const d = state.draft;
    if (d.creator) {
      // Invariant: Follow-ups await the draft's creator id and use the same
      // agent. Fast repeat sends must not spawn a second conversation.
      job = newJob({
        draft: false,
        convId: d.creator.convId,
        waitFor: d.creator,
        content,
        attachmentIds,
      });
    } else {
      // Invariant: First send creates once, then delivers. Files added
      // meanwhile await the saved owner rather than racing the transferring
      // draft lease.
      const { convIdReady, resolveConvId } = conversationIdLease(null);
      const earlier = earlierAgent(d);
      // The upload token would find the earlier agent too.
      if (d.earlier && !earlier && !staged.some(({ url }) => url))
        d.attachmentDraft = undefined;
      job = newJob({
        draft: true,
        ...pickDraftSettings(d),
        agentId: earlier ?? newAgentId(),
        typed: { text, files: staged },
        convIdReady,
        resolveConvId,
        convId: null,
        content,
        attachmentIds,
        files,
      });
      d.creator = job;
      d.refusal = undefined;
      if (files) {
        moveToAgent(files, null);
        followSent(files, repaintFiles);
        keepFiles(files);
      }
      keepFirstMessage(job);
    }
    startUserSend(job.convId, () => {
      jobs.push(job);
      const first = jobs.find((other) => other === job.waitFor);
      if (first && !first.convId && creatingSaved(first))
        keepFirstMessage(first);
      (d.pending = d.pending || []).push({
        role: "user",
        content,
        files: files?.map(sendFile),
      });
      takeAttachmentsForSend();
      clearComposer(composerOwner);
      renderDraft();
    });
  } else {
    job = newJob({
      draft: false,
      convId: state.selectedId,
      content,
      attachmentIds,
      files,
    });
    try {
      if (job.convId) saveJob(job);
    } catch {
      setSendStatus(
        "Couldn't save this message. Keep it here and try again.",
        "error",
      );
      return;
    }
    startUserSend(job.convId, () => {
      jobs.push(job);
      takeAttachmentsForSend();
      clearComposer(composerOwner);
      repaintOutbox();
    });
  }
  runJob(job);
  renderSendStatus();
}

/** Save a message in this browser until its agent has it. */
function saveJob(job: SendJob): void {
  job.sinceOffset = newestCommittedOffset(job.convId!);
  job.created = Math.max(Date.now(), ...jobs.map((j) => (j.created ?? 0) + 1));
  if (savedSends().length >= 100) throw new Error("Too many pending messages");
  persistSend(savedJob(job));
  job.persisted = true;
  if (job.files) {
    keepFiles(job.files);
    startUploads(job);
  }
  modelStep("ConversationRun", "Save", job.convId!, {
    params: [job.clientId],
  });
}

// One job's resilient attempt: (create the agent, drafts only) + deliver the
// message. Guards on job.inFlight so a backoff timer and the "online" event
// can't double-fire the same job; stores job.convId after create so a retry
// never spawns a second agent.
function savedJob(job: SendJob): SavedSend {
  return {
    convId: job.convId!,
    content: job.content,
    ...(job.files
      ? { files: job.files.map(sendFile) }
      : { attachmentIds: job.attachmentIds }),
    waited: job.waited,
    clientId: job.clientId,
    sinceOffset: job.sinceOffset ?? 0,
    created: job.created ?? Date.now(),
    failed: job.failed,
    error: job.error,
  };
}

function repaintOutbox(): void {
  state.openConvHash = "";
  repaintFiles();
}

function repaintFiles(): void {
  if (state.selectedId === DRAFT) return;
  if (state.currentConv?.id === state.selectedId) paint(state.currentConv);
  else renderColdOutbox(state.selectedId);
}

/** Turn an uploaded message into an ordinary one that links its files. */
function linkFiles(job: SendJob): void {
  const files = job.files!;
  const linked = {
    ...linkedMessage(job.content, files),
    files: undefined,
    waited: true,
  };
  // If saving fails, the job keeps its files for the next try.
  if (job.persisted) persistSend(savedJob({ ...job, ...linked }));
  Object.assign(job, linked);
  releaseSent(files, "linked");
  repaintOutbox();
}

function dropJob(
  job: SendJob,
  by: "removed" | "another tab" = "another tab",
): void {
  clearTimeout(job.timer);
  jobs = jobs.filter((item) => item !== job);
  if (job.files) releaseSent(job.files, by);
}

function startUploads(job: SendJob): void {
  uploadMessageFiles(job, {
    changed: repaintFiles,
    async uploaded() {
      if (!job.persisted) return;
      await withSendLock(job.convId!, async () => {
        if (job.files && savedSend(job.clientId)?.files) linkFiles(job);
      }).catch(() => {}); // `runJob` links them if this could not.
    },
    failed(reason) {
      if (!jobs.includes(job)) return;
      failJob(job, `${reason} — Retry now`);
      repaintOutbox();
    },
    ended: () => void runJob(job),
  });
}

/** The agent exists: save the messages for it, then upload any files to it. */
function agentCreated(job: SendJob): void {
  job.draft = false;
  job.inFlight = false;
  if (job.files) moveToAgent(job.files, job.convId);
  try {
    saveJob(job);
    for (const later of jobs.filter(({ waitFor }) => waitFor === job)) {
      later.convId = job.convId;
      saveJob(later);
    }
  } catch {
    if (job.files && !job.persisted) startUploads(job);
  }
  forgetCreating(job);
  promoteDraft(job);
  if (!job.files) void runJob(job);
  poll();
  renderSendStatus();
}

/** Put an undelivered message back in the box, before anything typed since. */
function returnToBox(job: SendJob): void {
  jobs = jobs.filter((item) => item !== job);
  // Files picked since were waiting for this message's agent.
  const files = [
    ...(job.files ?? []),
    ...(job.draft ? takeAttachmentsForSend() : []),
  ];
  returnComposerText(currentUiOwnerId(), job.content);
  void returnToComposer(files);
}

/** Creating the agent was refused: nothing exists yet, so edit and resend. */
function returnFirstMessage(job: SendJob, reason: string): void {
  const draft = state.draft;
  // The New agent page offers a draft that is no longer open.
  if (draft?.creator !== job) return failJob(job, reason);
  forgetCreating(job);
  draft.creator = undefined;
  draft.pending = undefined;
  // The refusal may be about the upload token; uploaded files still need it.
  const token = job.files!.some(({ url }) => url) ? job.attachmentDraft : null;
  draft.attachmentDraft = token ?? undefined;
  draft.attachmentDraftPromise = undefined;
  returnToBox(job);
  renderDraft();
  draft.refusal = reason;
  renderSendStatus();
}

const watchedHealth = new Set<string>();
function watchSendConnection(convId: string): void {
  const backend = backendFor(convId);
  if (watchedHealth.has(backend.label)) return;
  watchedHealth.add(backend.label);
  let previous = backend.connectionHealth.snapshot().phase;
  backend.connectionHealth.subscribe((snapshot) => {
    const recovered =
      snapshot.phase === "connected" && previous !== "connected";
    previous = snapshot.phase;
    if (recovered) queueMicrotask(retryPendingJobs);
  });
}

async function runJob(job: SendJob): Promise<void> {
  if (job.inFlight || job.locked || job.failed || !jobs.includes(job)) return;
  if (!job.persisted || !job.convId) {
    if (job.files && job.convId) {
      if (!filesReady(job)) return startUploads(job);
      linkFiles(job);
    }
    return runJobAttempt(job);
  }
  job.locked = true;
  job.inFlight = true;
  let waiting = false;
  try {
    await outboxReady;
    watchSendConnection(job.convId);
    await withSendLock(job.convId, async () => {
      const pending = savedSends().filter((send) => send.convId === job.convId);
      const current = pending.find((send) => send.clientId === job.clientId);
      if (!current) return dropJob(job);
      if (current.failed) {
        job.failed = true;
        job.error = current.error;
        return;
      }
      if (current.files) {
        if (!job.files || !filesReady(job)) {
          waiting = true;
          if (job.files) startUploads(job);
          return;
        }
        linkFiles(job);
      } else if (job.files) {
        // Another tab uploaded them: send what it saved.
        releaseSent(job.files, "another tab");
        job.files = undefined;
        job.waited = true;
        job.content = current.content;
        job.attachmentIds = current.attachmentIds!;
      }
      if (pending[0]?.clientId !== job.clientId) {
        waiting = true;
        return;
      }
      job.inFlight = false;
      modelStep("ConversationRun", "Attempt", current.convId, {
        params: [job.clientId],
      });
      await runJobAttempt(job);
      if (jobs.includes(job)) persistSend(savedJob(job));
    });
  } catch {
    job.retry = Math.min(job.retry + 1, 6);
    job.timer = setTimeout(() => runJob(job), 30000) as unknown as number;
  } finally {
    job.inFlight = false;
    job.locked = false;
    if (!waiting) repaintOutbox();
    renderSendStatus();
  }
}

function failJob(job: SendJob, error?: string): void {
  job.failed = true;
  if (error !== undefined) job.error = error;
  renderSendStatus();
}

async function runJobAttempt(job: SendJob): Promise<void> {
  if (job.inFlight) return;
  job.inFlight = true;
  let r: Response | undefined,
    failed = false;
  try {
    // Invariant: Only an unbound boot-time job adopts the first selection;
    // retries of bound jobs never follow later navigation.
    if (!job.draft && !job.convId && !job.waitFor) {
      job.waitingForSelection = true;
      renderSendStatus();
      await waitForInitialAuthoritativeRead();
      job.waitingForSelection = false;
      const target = job.convId || state.selectedId;
      if (
        !target ||
        target === DRAFT ||
        target !== state.selectedId ||
        unavailableReason(target)
      ) {
        job.inFlight = false;
        return failJob(
          job,
          job.convId
            ? `Message not sent to ${state.nodes[target]?.title || target}. — Retry now`
            : "Choose an agent before sending. — Retry now",
        );
      }
      job.convId = target;
      renderSendStatus();
    }
    if (job.draft && !job.convId) {
      const refuse = (reason: string) =>
        job.files ? returnFirstMessage(job, reason) : failJob(job, reason);
      if (job.level == null && job.parent === null && job.tags?.length) {
        const settings = await newAgentSettings();
        job.level = job.tags
          .map((tag) => settings?.defaults?.[tag]?.effort)
          .find((value) => value !== undefined);
        if (creatingSaved(job)) keepFirstMessage(job);
      }
      const backend = sendBackend(job);
      let refused: Response | null = null;
      if (
        backend.label &&
        job.level != null &&
        job.level > LEGACY_EFFORT_MAX_LEVEL
      ) {
        const ladder = await backend.call(
          "GET /api/settings/effort-levels",
          {},
          { availability: "core" },
        );
        if (!ladder.ok) refused = ladder;
        else if (!(await ladder.json()).levels?.[job.level]) {
          job.inFlight = false;
          return refuse(
            `${backend.label} does not support effort level ${job.level}. Update the backend, then retry.`,
          );
        }
      }
      if (!refused && job.files && !job.attachmentDraft) {
        // After a reload, only this token still finds the same agent.
        const token = await backend.call(
          "POST /api/attachment-drafts",
          {},
          { timeoutMs: 30_000 },
        );
        if (!token.ok) refused = token;
        else {
          const { id } = (await token.json()) as { id: string };
          job.attachmentDraft = conversationId(backend.label, id);
          keepFirstMessage(job);
        }
      }
      // Older servers ignore the id. After a reload the page may not know yet
      // whether this one takes it.
      const id = job.agentId;
      const body = conversationCreationBody({
        ...job,
        id,
        parent: job.parent ? parseConversationId(job.parent).cid : job.parent,
        attachmentDraft: job.attachmentDraft
          ? parseConversationId(job.attachmentDraft).cid
          : job.attachmentDraft,
      });
      // Invariant: Unless the server takes the id, no client timer may abort a
      // request that the server could commit before our retry creates a
      // duplicate. Creates took up to 1.4 s, after at most 3 s of waiting for
      // other tree changes.
      const cr =
        refused ??
        (await backend.call(
          "POST /api/conversations",
          { body },
          {
            availability: "core",
            timeoutMs: id && backend.createTakesId ? 30_000 : 0,
          },
        ));
      if (cr.status === 401) {
        job.inFlight = false;
        return failJob(
          job,
          "Session expired — message kept. Log in to continue.",
        );
      }
      if (!cr.ok) {
        if (cr.status >= 400 && cr.status < 500) {
          let detail = "Couldn't create this agent.";
          try {
            detail =
              ((await cr.json()) as { detail?: string }).detail || detail;
          } catch {}
          job.inFlight = false;
          return refuse(job.files ? detail : `${detail} — Retry now`);
        }
        throw new Error("create failed");
      }
      job.convId = conversationId(
        backend.label,
        ((await cr.json()) as { id: string }).id,
      );
      treeOf(backend).noteCreation(parseConversationId(job.convId).cid);
      job.resolveConvId?.(job.convId);
      return agentCreated(job);
    } else if (job.waitFor && !job.convId) {
      // Invariant: Followers await their creator without consuming network
      // retries. If creation gives up, followers give up too; otherwise they
      // wait locally.
      if (job.waitFor.failed) {
        job.inFlight = false;
        return failJob(job);
      }
      if (!job.waitFor.convId) {
        job.inFlight = false;
        job.timer = setTimeout(() => runJob(job), 300) as unknown as number;
        return;
      }
      job.convId = job.waitFor.convId;
    }
    // Invariant: Polling may show delivery before this request returns; keep
    // the pre-send floor.
    job.sinceOffset ??= job.convId ? newestCommittedOffset(job.convId) : 0;
    // Invariant: Every retry reuses the job id, safely replaying an admitted
    // ack. Network errors/5xx retain retries; permanent validation errors stay
    // failed.
    r = await deliverQueuedUserMessage(
      job.convId || "",
      {
        content: job.content,
        client_message_id: job.clientId,
        ...(job.attachmentIds.length
          ? { attachment_ids: job.attachmentIds }
          : {}),
      },
      { availability: "core", timeoutMs: 10_000 },
    );
  } catch {
    failed = true;
  }
  job.inFlight = false;
  // ConversationRun: a 4xx is the server's refusal; any reply ends the attempt.
  const replied = (refused: boolean) => {
    if (!job.persisted || !job.convId) return;
    const params = [job.clientId];
    if (refused) modelStep("ConversationRun", "Reject", job.convId, { params });
    modelStep("ConversationRun", "Respond", job.convId, { params });
  };
  if (r && r.status === 401) {
    replied(true);
    return failJob(job, "Session expired — message kept. Log in to continue.");
  }
  if (r?.status === 404) {
    replied(true);
    return failJob(job, "This agent is no longer available. — Retry now");
  }
  if (
    (r && r.status >= 400 && r.status < 500) ||
    (parseConversationId(job.convId || "").label && r?.status === 424)
  ) {
    replied(true);
    let detail = "This message could not be accepted.";
    try {
      const body = (await r.json()) as { detail?: unknown };
      if (typeof body.detail === "string") detail = body.detail;
    } catch {}
    return failJob(job, `${detail} — Retry now`);
  }
  if (!failed && r && r.ok) {
    try {
      const result = (await r.json()) as {
        message_id?: unknown;
        steer?: unknown;
      };
      if (typeof result.message_id === "string")
        job.messageId = result.message_id;
      job.steered = result.steer === true;
      replied(false);
      if (job.steered && job.convId) requestUiRefresh(job.convId);
      jobSucceeded(job);
      return;
    } catch {}
  }
  if (job.persisted && job.convId)
    modelStep("ConversationRun", "Retry", job.convId, {
      params: [job.clientId],
    });
  job.retry = Math.min(job.retry + 1, 6);
  const delay = Math.min(30000, 1000 * 2 ** (job.retry - 1));
  job.timer = setTimeout(() => runJob(job), delay) as unknown as number;
  renderSendStatus();
}

function jobSucceeded(job: SendJob): void {
  clearTimeout(job.timer);
  if (job.persisted) forgetSend(job.clientId);
  jobs = jobs.filter((j) => j !== job);
  queueMicrotask(retryPendingJobs);
  if (!job.draft && job.convId) clearStopForNewTurn(job.convId);
  if (!job.draft && job.convId && job.convId === state.selectedId)
    addOptimisticPending(
      job.convId,
      job.content,
      job.sinceOffset ?? 0,
      job.messageId,
    );
  state.openConvHash = "";
  poll();
  renderSendStatus();
}

function promoteDraft(job: SendJob): void {
  // Invariant: Promote only the draft still on screen, preserving its thread.
  // After navigation, the created agent appears through polling, never steals
  // view.
  if (
    job.convId &&
    state.selectedId === DRAFT &&
    state.draft &&
    state.draft.creator === job
  ) {
    adoptDraftSkills(job.convId);
    pinUserSend(job.convId);
    navigate({ kind: "promote", agent: job.convId });
  }
}

function retryPendingJobs({ resetBackoff = false } = {}): void {
  for (const job of jobs)
    if (!job.failed && !job.inFlight) {
      clearTimeout(job.timer);
      if (resetBackoff) job.retry = 0;
      void runJob(job);
    }
  renderSendStatus();
}

function restoreOutbox(): void {
  try {
    const stored = savedSends();
    for (const job of jobs.filter((job) => job.persisted)) {
      if (
        !stored.some((send) => send.clientId === job.clientId) &&
        !job.inFlight
      ) {
        dropJob(job);
      }
    }
    for (const send of stored) {
      const existing = jobs.find((job) => job.clientId === send.clientId);
      if (existing) {
        existing.persisted = true;
        existing.created = send.created;
      } else {
        const files = send.files?.map((file) =>
          storedAttachment(file, send.convId),
        );
        if (files) followSent(files, repaintFiles);
        jobs.push({
          ...send,
          attachmentIds: send.attachmentIds ?? [],
          files,
          draft: false,
          persisted: true,
          retry: 0,
          timer: 0,
          inFlight: false,
        });
      }
    }
    if (!state.selectedId && jobs.some((job) => job.persisted)) {
      const requested =
        bootAgentLink().id || localStorage.getItem(LAST_AGENT_KEY);
      const target = jobs.find(
        (job) => job.persisted && job.convId === requested,
      )?.convId;
      if (target) navigate({ kind: "correct", cause: "outbox", agent: target });
    }
    repaintOutbox();
    retryPendingJobs();
  } catch {}
}

window.addEventListener("recurse:composer-outbox-change", restoreOutbox);
window.addEventListener("recurse:backends-change", () => retryPendingJobs());
/** Take a waiting message out of the outbox, under the lock that delivers it. */
function onPendingSend(
  action: "remove" | "edit",
  take: (job: SendJob, undelivered: boolean) => void,
): void {
  window.addEventListener(`recurse:${action}-pending-send`, (event) => {
    const clientId = (event as CustomEvent<string>).detail;
    const job = jobs.find((job) => job.clientId === clientId);
    if (!job?.convId) return;
    // Invariant: Only a message that still waits for files was never delivered.
    void withSendLock(job.convId, async () =>
      take(job, !!savedSend(clientId)?.files),
    )
      .then(() => {
        repaintOutbox();
        retryPendingJobs();
      })
      .catch(() => {
        setSendStatus(`Couldn't ${action} this message. Try again.`, "error");
      });
  });
}
onPendingSend("remove", (job, undelivered) => {
  forgetSend(job.clientId);
  dropJob(job, undelivered ? "removed" : "another tab");
});
onPendingSend("edit", (job, undelivered) => {
  if (!undelivered || job.convId !== state.selectedId) return;
  forgetSend(job.clientId);
  returnToBox(job);
});
window.addEventListener("beforeunload", (event) => {
  const unsaved = jobs.some(
    (job) =>
      (job.files || job.draft) &&
      ((!job.persisted && !creatingSaved(job)) || !filesKept(job)),
  );
  if (unsaved) event.preventDefault();
});

window.addEventListener("online", () => {
  // Invariant: connection.ts updates health in synchronous online listeners.
  // Retry/send status runs afterward, so it reads the new connection state.
  queueMicrotask(() => retryPendingJobs({ resetBackoff: true }));
});
window.addEventListener("offline", () => renderSendStatus());

// Instant + client-side: show a blank thread and focus the box right away.
// The agent is created on the server only when the first message is sent.
function startDraft(spec: DraftSpec): void {
  if (sharedTrees !== null && (!spec.parent || !state.nodes[spec.parent]))
    return;
  // Invariant: A draft is its own history entry, addressed by the parent it
  // will be created under, so Back closes it and lands on that parent.
  navigate({
    kind: "draft",
    draft: {
      ...snapshotNewSubagentDefaults(),
      ...spec,
      uiStateId: newDraftUiOwnerId(),
    },
  });
  const host = $("#unsent-drafts");
  if (!host) return;
  host.replaceChildren();
  for (const creator of jobs) {
    if (
      !creator.draft ||
      !creator.failed ||
      creator.convId ||
      creator.parent !== spec.parent ||
      (creator.backendLabel || "") !== (spec.backendLabel || "")
    )
      continue;
    const reopen = document.createElement("button");
    reopen.className = "btn";
    reopen.textContent = "Reopen unsent draft";
    const preview = document.createElement("p");
    preview.className = "draft-sub";
    preview.textContent =
      creator.content.length > 36
        ? `${creator.content.slice(0, 36)}…`
        : creator.content;
    reopen.onclick = async () => {
      if (
        (inputEl.value || hasStagedAttachments()) &&
        !(await askToConfirm({
          title: "Discard this draft and reopen the unsent one?",
          keep: "Keep editing",
          confirm: "Discard draft",
        }))
      )
        return;
      if (!reopen.isConnected) return;
      if (creator.files) {
        navigate({
          kind: "draft",
          draft: {
            ...pickDraftSettings(creator),
            ...spec,
            uiStateId: newDraftUiOwnerId(),
          } as Draft,
        });
        forgetCreating(creator);
        return returnToBox(creator);
      }
      navigate({
        kind: "draft",
        draft: {
          parent: spec.parent,
          backendLabel: creator.backendLabel,
          uiStateId: newDraftUiOwnerId(),
          creator,
          pending: jobs
            .filter((job) => job === creator || job.waitFor === creator)
            .map((job) => ({ role: "user", content: job.content })),
        },
      });
    };
    host.append(preview, reopen);
  }
}
/** Open a top-level draft immediately, with optional preselected tags. */
export function startNewAgent(backendLabel = "", tags?: string[]): void {
  startDraft({ parent: null, backendLabel, tags });
}
const newTop = $<HTMLButtonElement>("#new-top")!;
newTop.hidden = sharedTrees !== null;
newTop.onclick = () => startNewAgent();
if (!can("operate")) newTop.remove();
if (!can("message"))
  queueMicrotask(() => {
    // Guests can't send yet. Other modules read the composer's controls
    // while loading, so it goes once they have.
    $("#status-details")!.after($("#status-bar")!);
    $("#composer")!.remove();
  });

sendEl.onclick = (event: MouseEvent) => {
  // Invariant: A long-press only peeked at the tip; it must neither send nor
  // arm.
  if (consumeComposerStopHold()) return;
  if (event.detail && sendEl.classList.contains("stop"))
    sendEl.focus({ preventScroll: true });
  const intent = activateComposerControl();
  if (intent === "send") send();
  else if (intent === "prepare-stop") {
    const generation = activeComposerStopPreparation();
    if (generation !== null)
      void prepareStopTarget().then((target) =>
        armPreparedComposerStop(target, generation),
      );
  } else if (intent === "stop")
    void requestStop(event.detail === 0 ? "keyboard" : "click");
};

inputEl.addEventListener("input", () => {
  // Invariant: Any edit cancels a pending Stop confirmation. Clearing the text
  // after typing can return the control to Stop, but never to an already-hot
  // Stop.
  disarmComposerStop();
  // Invariant: Input events (including IME composition updates) only snapshot
  // the active owner; they never trigger restoration or synchronous browser
  // storage.
  noteComposerInput(activeComposerOwnerId());
  autosize();
  refreshAttachmentSendState();
  refreshSkillAutocomplete();
});
inputEl.addEventListener("select", () =>
  noteComposerInput(activeComposerOwnerId()),
);
/** Re-fit the composer when its placeholder or width changes. The placeholder
 * counts toward its height, so it fits the same way typed text does. */
function fitComposerToPlaceholder(): void {
  let queued = false;
  const fit = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      if (inputEl.clientWidth) autosize();
    });
  };
  new MutationObserver(fit).observe(inputEl, {
    attributeFilter: ["placeholder"],
  });
  let width = 0;
  new ResizeObserver(() => {
    if (inputEl.clientWidth === width) return;
    width = inputEl.clientWidth;
    fit();
  }).observe(inputEl, { box: "content-box" });
}
fitComposerToPlaceholder();

function refreshRestoredComposer(): void {
  // Bind boot sends before a slow tree read can outlive the first selection.
  if (state.selectedId && state.selectedId !== DRAFT)
    for (const job of jobs)
      if (
        !job.convId &&
        !job.draft &&
        !job.waitFor &&
        (job.waitingForSelection || job.failed)
      ) {
        job.convId = state.selectedId;
        if (job.failed) job.error = "Message not sent — Retry now";
      }
  renderSendStatus();
  closeComposerAutocomplete();
  autosize();
  refreshAttachmentSendState();
}
document.addEventListener(
  "recurse:composer-state-restored",
  refreshRestoredComposer,
);
window.addEventListener("recurse:tree-authoritative", () => {
  const validOwners = new Set(Object.keys(state.nodes));
  for (const ownerId of pendingRecoveredAttachmentOwners)
    if (!validOwners.has(ownerId)) conversationUiState.remove(ownerId);
  pendingRecoveredAttachmentOwners = [];
  const recovery = pendingSavedRecovery;
  if (!recovery) return;
  const target = resolveAuthRecoveryOwner(
    recovery.owner,
    new Set(Object.keys(state.nodes)),
    state.selectedId,
  );
  // Invariant: The textarea stays editable while the first tree loads. Preserve
  // what is live now—not merely the login snapshot—so early typing/caret
  // changes cannot be erased at owner validation.
  const recoveredInput = inputEl.value;
  const recoveredStart = inputEl.selectionStart ?? recoveredInput.length;
  const recoveredEnd = inputEl.selectionEnd ?? recoveredInput.length;
  // Invariant: Unrelated text stays untouched; restoring work corrects current
  // history instead of adding a view the reader never chose.
  if (target !== state.selectedId)
    navigate({ kind: "correct", cause: "recover", agent: target });
  else switchComposerOwner(target, true);
  if (recovery.owner && target !== recovery.owner)
    abandonStagedAttachments(recovery.uiStateId);
  else transferStagedAttachmentOwner(recovery.uiStateId, target);
  conversationUiState.remove(recovery.uiStateId);
  setPendingSavedRecovery(null);
  setAttachmentInputBlocked(false);
  restoreComposerValue(target, {
    text: recoveredInput,
    selectionStart: recoveredStart,
    selectionEnd: recoveredEnd,
  });
  refreshRestoredComposer();
});
addEventListener("pagehide", () => {
  const ownerId = activeComposerOwnerId();
  snapshotComposerOwner(ownerId);
  conversationUiState.flush(ownerId);
});
restoreAfterLogin();
void outboxReady
  .then(restoreOutbox)
  .then(() =>
    sweepBytes(
      new Set(
        savedSends().flatMap(({ files }) => files?.map(({ key }) => key) ?? []),
      ),
    ),
  )
  .catch(() => {});
refreshRestoredComposer();
