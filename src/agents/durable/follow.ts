// @tla specs/tla/conversation/ConversationRun.tla: Promote keeps FIFO after Stop/restart.
// Follow run, shells, queue, model, usage and safety watches/commits; drop
// listeners on disconnect; observer callbacks never read the session. Promote
// idle queued input; write lost-task rows; kick reporter. Usage is per storage session.
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  InboxDoc,
  LiveDoc,
  ToolTask,
  type CommitPublication,
  type Conversation,
  type EntryId,
  type Harness,
  type LiveState,
  type TaskId,
  type ToolTaskInput,
} from "@earendil-works/pi-durable";
import { assistantContextUsage } from "../runtime/context_usage.ts";
import { createdPrUrls } from "../../pull_request";
import { pendingRows } from "./durable_rows.ts";
import { lostTasks, taskFailures } from "./failure_log.ts";
import { ReportDoc, type Reporter } from "./report.ts";
import { forConversation } from "./side_conversations.ts";
import {
  SCRIPT_TASK,
  scriptBackgrounded,
  type ScriptInput,
  scriptLabel,
  SHELL_TASK,
} from "../../extensions/core/shells/index.ts";
import {
  continuationNote,
  queuedCompaction,
  writeContinuationNote,
} from "../../extensions/core/context/durable-compaction.ts";
import {
  safetyOffRevision,
  safetyReviewOff,
  safetyReviewUnavailable,
} from "../../safety";
import type { questionTasks } from "./host/plugin_tasks";
import { WARNING } from "../../observability/runtime_logging";
import { modelStep } from "../../utils";

type Rec = Record<string, unknown>;

export type RunEnd = {
  /** It was stopped. */
  aborted: boolean;
  /** Its Durable conversation. */
  conversation: string;
  /** The input that started it. */
  run?: string;
};

interface ShellInput {
  silent?: boolean;
  pid: number;
  identity: string;
  shellId: string;
  command: string;
  mode: "background" | "monitor";
  startedAt: number;
  /** Its command ended; processes that left running keep it. */
  left?: "notify" | "quiet";
}

/** A live shell or backgrounded-script task as the shell list shows it; a
 * script has no process. */
export function listedShell(
  kind: string,
  input: unknown,
  state: { status: string; checkpoint?: unknown },
): ShellInput | undefined {
  if (state.status === "completing" || state.status === "terminal") return;
  if (kind === SHELL_TASK) {
    const { left } = (state.checkpoint ?? {}) as Pick<ShellInput, "left">;
    return { ...(input as ShellInput), ...(left ? { left } : {}) };
  }
  if (kind !== SCRIPT_TASK || !scriptBackgrounded(state.checkpoint)) return;
  const script = input as ScriptInput;
  return {
    pid: 0,
    identity: "",
    shellId: script.scriptId,
    command: `codemode: ${scriptLabel(script.code)}`,
    mode: "background",
    startedAt: script.startedAt,
  };
}

export interface LiveRow {
  contextUsage?: Rec | null;
  runId?: string;
  runTaskId?: TaskId;
  runFirstEntry?: number;
  /** InboxDoc items, set synchronously from commits. */
  queued?: number;
  pending: Rec[];
  safetyOff?: boolean;
  /** The request revision of an OFF recurse.safety document. */
  safetyOffRev?: number;
  safetyUnavailable?: string;
  shells: Map<unknown, ShellInput>;
  questions?: ReturnType<typeof questionTasks>;
  modelError?: string;
  /** Model-step trace of this storage generation, while steps are recorded. */
  trace?: string;
}

interface FollowInput {
  events?: import("../../events").RecurseEvents;
  cid: string;
  harness: Harness;
  conversation: Conversation;
  row: LiveRow;
  reporter: Reporter | null;
  /** The Harness root also follows Session-scoped changes. */
  root: boolean;
  /** Set once the Harness resumed: queued input may be promoted. */
  ready(): boolean;
  state(): { closing: boolean; rotating: boolean; deleting: boolean };
  /** Whether `row` is still the conversation's live row. */
  current(): boolean;
  syncAgent(): Promise<void>;
  clearPending?(): void;
  onIdle?(): void;
  activityChanged?(): void;
  committed?(publication: CommitPublication): void;
  /** One committed reply's provider usage, for the lifetime token counter. */
  usageRecorded?(usage: Rec): void;
  contextChanged?(): void;
  model(): { provider: string; model: string };
  log(event: string, fields: Rec, level?: number): void;
  rowChanged(): void;
  viewChanged?(): void;
  safetyChanged(): void;
  /** PRs a tool call that started at `since` (epoch seconds) created. */
  prsCreated?(urls: string[], since: number): void;
  /** `requests`: the request ids of the inputs this reply answered. */
  replyFinished?(
    reply: string,
    text: string,
    current: () => boolean,
    requests: string[],
  ): void;
  sideReply?(key: string): Promise<void>;
  questionAsked?(question: string): void;
  /** A run ended, however. */
  runEnded?(end: RunEnd): void;
  /** Trace file name for model steps; set only while they are recorded. */
  traceInstance?: string;
}

const REPLY_IMAGE_MAX_CHARS = 64 * 1024;

/** One committed answer can settle several steered inputs. */
function finalAnswer(
  publication: CommitPublication,
): [EntryId, string[]] | undefined {
  let answer: EntryId | undefined;
  for (const change of publication.changes) {
    if (change.type !== "submission") continue;
    const { value } = change;
    if (
      value.status === "done" &&
      "answer" in value &&
      value.answer !== undefined &&
      (answer === undefined || value.answer > answer)
    )
      answer = value.answer;
  }
  if (answer === undefined) return undefined;
  const requests: string[] = [];
  for (const change of publication.changes)
    if (
      change.type === "submission" &&
      change.value.status === "done" &&
      change.value.answer === answer &&
      change.value.requestId !== undefined
    )
      requests.push(change.value.requestId);
  return [answer, requests];
}

/** The run a LiveDoc change in this commit leaves, if any. */
function liveRun(
  publication: CommitPublication,
  id: Conversation["id"],
): LiveState["run"] {
  for (const change of publication.changes)
    if (
      change.type === "document" &&
      change.conversationId === id &&
      change.record.kind === LiveDoc.definition.kind &&
      change.kind === "change"
    )
      return (change.value as LiveState).run;
  return undefined;
}

function imageReplyText(content: unknown): string | undefined {
  if (typeof content === "string")
    return content.length <= REPLY_IMAGE_MAX_CHARS ? content : undefined;
  if (!Array.isArray(content) || content.length > 256) return undefined;
  const parts: string[] = [];
  let size = 0;
  for (const part of content) {
    if (part?.type !== "text" || typeof part.text !== "string") continue;
    size += part.text.length;
    if (size > REPLY_IMAGE_MAX_CHARS) return undefined;
    parts.push(part.text);
  }
  return parts.join("");
}

// Successful model bash calls this commit settled whose output names a pull
// request: [assistant entry, call id, output text, start in epoch seconds].
function prOutputs(
  publication: CommitPublication,
): [EntryId, string, string, number][] {
  const calls = new Map<string, EntryId>();
  for (const change of publication.changes)
    if (
      change.type === "task" &&
      change.value.kind === ToolTask.definition.name &&
      (change.value.input as Rec)?.kind === "model"
    ) {
      const input = change.value.input as unknown as ToolTaskInput & {
        kind: "model";
      };
      calls.set(input.callId, input.assistant);
    }
  return publication.changes.flatMap((change) => {
    if (change.type !== "entry" || change.value.kind !== "pi.tool-result")
      return [];
    const message = change.value.model?.[0] as Rec | undefined;
    const text = (Array.isArray(message?.content) ? message.content : [])
      .map((part: Rec) => (part.type === "text" ? String(part.text) : ""))
      .join("\n");
    const assistant = calls.get(String(message?.toolCallId));
    return assistant !== undefined &&
      message?.toolName === "bash" &&
      message.isError !== true &&
      text.includes("/pull/")
      ? [
          [
            assistant,
            String(message!.toolCallId),
            text,
            (Number(message!.timestamp) - Number(message!.durationMs ?? 0)) /
              1000,
          ],
        ]
      : [];
  });
}

export async function followConversation(input: FollowInput): Promise<{
  track(): Promise<void>;
  retrack(): Promise<void>;
  stop(): void;
}> {
  const { cid, harness, conversation, row, reporter } = input;
  const generation = (await harness.snapshot(
    ReportDoc,
    conversation.id,
    context,
  ))!.generation;
  const session = `${cid}:d-${generation}`;
  const blocked = () => {
    const { closing, rotating, deleting } = input.state();
    return closing || rotating || deleting;
  };
  const report = (event: string) => (error: unknown) =>
    input.log(event, {
      cid,
      error: error instanceof Error ? error.message : String(error),
    });
  let requests = new Map<string, string>();

  let noteDue = true;
  let syncError: string | undefined;
  const track = async () => {
    const run = (await harness.snapshot(LiveDoc, conversation.id, context))
      ?.run;
    if (run === undefined) input.onIdle?.();
    const inbox = await harness.snapshot(InboxDoc, conversation.id, context);

    const known = new Map<string, string>();
    for (const item of inbox?.items ?? []) {
      const key = String(item.id);
      const requestId =
        requests.get(key) ??
        (await (await harness.submission(item.id, context))?.status(context))
          ?.requestId;
      if (requestId) known.set(key, requestId);
    }
    requests = known;
    row.pending = pendingRows(inbox, known);
    // Invariant: After a compaction, the model reads one continuation note at
    // its next turn. It is written before queued input is placed, so the next
    // run has it.
    if (noteDue && run === undefined && input.ready() && !blocked()) {
      noteDue = false;
      const note = await writeContinuationNote(conversation, context).catch(
        (error: unknown) => {
          report("durable_continuation_note_failed")(error);
          return "busy" as const;
        },
      );
      if (note === "busy") noteDue = true;
    }
    // Invariant: Empty edits queue a boundary without changing model context;
    // display-only writes bypass the inbox. Idle promotion starts the oldest.
    // Queued writes precede input, so an unplaced compaction receives its
    // continuation note before the next run.
    const oldest = inbox?.items[0];
    // Invariant: A model that cannot apply (unknown) keeps queued input
    // queued, its oldest row showing the error: it never runs on the previous
    // model.
    let synced = true;
    if (run !== undefined) row.modelError = syncError = undefined;
    if (input.ready() && run === undefined && !input.state().closing)
      await input.syncAgent().then(
        () => {
          row.modelError = syncError = undefined;
        },
        (error: unknown) => {
          synced = false;
          if (syncError !== String(error))
            report("durable_model_sync_failed")(error);
          row.modelError = syncError = String(error);
        },
      );
    if (
      synced &&
      input.ready() &&
      run === undefined &&
      oldest !== undefined &&
      !blocked()
    )
      await conversation.submit(
        {
          type: "write",
          requestId: `promote:${String(oldest.id)}`,
          entry: inbox!.items.some(queuedCompaction)
            ? continuationNote()
            : { kind: "recurse.promote", edits: [] },
        },
        context,
      );
    input.clearPending?.();
    reporter?.recheck();
    const off = await safetyReviewOff(harness, conversation, context);
    const rev = await safetyOffRevision(harness, conversation, context);
    const unavailable = await safetyReviewUnavailable(
      harness,
      conversation,
      context,
    );
    if (
      input.current() &&
      (row.safetyOff !== off ||
        row.safetyOffRev !== rev ||
        row.safetyUnavailable !== unavailable)
    ) {
      row.safetyOff = off;
      row.safetyOffRev = rev;
      row.safetyUnavailable = unavailable;
      input.safetyChanged();
    }
  };
  // Invariant: A commit listener must not call Session APIs, so read after it
  // returns. Reads run one at a time, and commits during a read cause one
  // more, so the last read always follows the last commit.
  let tracking = false;
  let again = false;
  const retrack = async () => {
    if (tracking) return void (again = true);
    tracking = true;
    try {
      do {
        again = false;
        await track().catch(() => undefined);
      } while (again);
    } finally {
      tracking = false;
    }
  };
  // Stop names the input across handovers, but aborts the current generation.
  const updateRun = (run: LiveState["run"]) => {
    const start =
      run && String(run.inputs[0] ?? `entry ${run.first ?? run.taskId}`);
    row.runId = run && `${generation}-${run.inputs[0] ?? `task-${run.taskId}`}`;
    row.runTaskId = run?.taskId;
    row.runFirstEntry =
      run?.first === undefined ? undefined : Number(run.first);
    return start;
  };
  let runStart = updateRun(
    (await harness.snapshot(LiveDoc, conversation.id, context))?.run,
  );
  const queued = (await harness.snapshot(InboxDoc, conversation.id, context))
    ?.items;
  row.queued = queued?.length;
  const waiting = new Set(queued?.map((item) => String(item.id)));
  const live = await conversation.watch(context);
  live.start(async (call) => {
    if (call.kind === "value" && input.current()) input.viewChanged?.();
  });
  let latestAnswer: EntryId | undefined;
  const traced =
    input.traceInstance && `${input.traceInstance}-${String(generation)}`;
  if (traced) row.trace = traced;
  const committed = (all: CommitPublication) => {
    input.committed?.(all);
    const publication = forConversation(all, conversation.id, input.root);
    if (publication.changes.length)
      queueMicrotask(() => {
        if (input.current()) input.viewChanged?.();
      });
    // Invariant: Settings are read on the Session line: use the adopted live
    // revision, not the asynchronous metadata snapshot, at the very next
    // boundary.
    for (const change of publication.changes) {
      if (change.type !== "entry") continue;
      if (change.value.kind === "pi.compaction") row.contextUsage = null;
      else if (change.value.kind === "pi.assistant") {
        const usage = assistantContextUsage(
          change.value.model?.[0] as Rec | undefined,
        );
        row.contextUsage = usage ? { ...usage, session } : null;
        if (usage) input.usageRecorded?.(usage);
      }
    }
    // ConversationRun send steps: a queued input, or one a run starts in its own
    // admission commit, is admitted; a `promote:` write marks idle promotion;
    // a queued input that ends unanswered was withdrawn (cancel or edit).
    // Agent inputs count too: they share the user admission path.
    const placed: string[] = [];
    for (const change of publication.changes)
      if (change.type === "submission" && change.value.type === "input") {
        const id = String(change.value.id);
        if (traced && change.value.status === "placed") placed.push(id);
        if (waiting.has(id)) {
          if (change.value.status !== "queued") waiting.delete(id);
          if (traced && change.value.status === "unanswered")
            modelStep("ConversationRun", "Withdraw", traced, { params: [id] });
          continue;
        }
        if (
          change.value.status === "queued" ||
          (change.value.status === "placed" &&
            !publication.changes.some(
              (other) =>
                other.type === "submission" &&
                other.value.requestId === `promote:${id}`,
            ) &&
            liveRun(publication, conversation.id)?.inputs[0] ===
              change.value.id)
        ) {
          input.events?.publish({ type: "message.arrived", agent: cid });
          if (change.value.status === "queued") waiting.add(id);
          if (traced)
            modelStep("ConversationRun", "Admit", traced, { params: [id] });
        }
      }
    let moved = false;
    let startedNow: string | undefined;
    for (const change of publication.changes)
      if (
        change.type === "document" &&
        change.record.kind === LiveDoc.definition.kind &&
        change.conversationId === conversation.id
      ) {
        const run =
          change.kind === "change"
            ? (change.value as LiveState).run
            : undefined;
        const before = row.runTaskId;
        const startedBy = runStart;
        runStart = updateRun(run);
        moved ||= row.runTaskId !== before;
        // A run ends when it goes, or when input queued behind it starts the
        // next run in the same commit; a run keeps its first input while its
        // generations hand over.
        if (before !== undefined && runStart !== startedBy) {
          const failure =
            change.kind === "change"
              ? (change.value as LiveState).runFailure
              : undefined;
          const aborted =
            failure?.reason === "aborted" && failure.taskId === before;
          if (traced && !startedBy?.startsWith("entry ")) {
            if (aborted) modelStep("ConversationRun", "Stop", traced);
            else modelStep("ConversationRun", "Complete", traced);
          }
          const end = {
            type: "agent.finished" as const,
            agent: cid,
            aborted,
            conversation: String(conversation.id),
            run: startedBy,
          };
          input.events?.publish(end);
          queueMicrotask(() => {
            if (input.current()) input.runEnded?.(end);
          });
        }
        if (runStart !== undefined && runStart !== startedBy)
          input.events?.publish({
            type: "agent.started",
            agent: cid,
            conversation: String(conversation.id),
            run: runStart,
          });
        if (traced && runStart !== startedBy && run?.inputs[0] !== undefined) {
          startedNow = String(run.inputs[0]);
          modelStep("ConversationRun", "Promote", traced, {
            placed: [startedNow],
          });
        }
      } else if (
        change.type === "document" &&
        change.record.kind === InboxDoc.definition.kind &&
        change.conversationId === conversation.id
      )
        row.queued = (
          change.kind === "change"
            ? (change.value as { items?: unknown[] })
            : undefined
        )?.items?.length;
      else if (
        change.type === "task" &&
        (change.value.kind === SHELL_TASK ||
          change.value.kind === SCRIPT_TASK) &&
        change.value.conversationId === conversation.id
      ) {
        const { id, state, input, kind } = change.value;
        const before = row.shells.get(id);
        const shell = listedShell(kind, input, state);
        if (shell) row.shells.set(id, shell);
        else row.shells.delete(id);
        moved ||= !shell !== !before || shell?.left !== before?.left;
      }
    for (const change of publication.changes) {
      if (
        change.type !== "task" ||
        change.value.conversationId !== conversation.id
      )
        continue;
      const known = row.questions?.listed.has(change.value.id);
      const question = row.questions?.update(change.value);
      if (question && !known)
        queueMicrotask(() => input.questionAsked?.(question.question));
      moved ||= !!known !== !!question;
    }
    if (traced && placed.some((id) => id !== startedNow))
      modelStep("ConversationRun", "Boundary", traced, {
        placed: placed.filter((id) => id !== startedNow),
      });
    if (
      publication.changes.some(
        (change) =>
          (change.type === "document" &&
            change.record.kind === AgentDoc.definition.kind) ||
          (change.type === "entry" &&
            (change.value.kind === "pi.compaction" ||
              change.value.kind === "recurse.note")),
      )
    )
      input.contextChanged?.();
    input.activityChanged?.();
    if (moved)
      queueMicrotask(() => {
        if (input.current()) input.rowChanged();
      });
    for (const failure of taskFailures(publication, input.model))
      input.log("durable_task_failed", { cid, ...failure }, WARNING);
    // Invariant: A lost reply or compaction gets an error row, never from
    // inside the commit listener.
    for (const { task, text } of lostTasks(publication))
      queueMicrotask(() => {
        const { closing, deleting } = input.state();
        if (closing || deleting) return;
        conversation
          .submit(
            {
              type: "write",
              requestId: `task-failure:${task}`,
              entry: {
                kind: "recurse.task-failure",
                data: { text, at: Date.now() },
              },
            },
            context,
          )
          .catch((error: unknown) =>
            input.log(
              "durable_task_failure_row_failed",
              { cid, error: String(error) },
              WARNING,
            ),
          );
      });
    if (
      publication.changes.some(
        (change) =>
          change.type === "entry" && change.value.kind === "pi.compaction",
      )
    )
      noteDue = true;
    for (const [assistant, callId, text, since] of prOutputs(publication))
      void conversation
        .entries(
          { minEntryId: assistant, maxEntryId: assistant },
          1,
          undefined,
          context,
        )
        .then(({ items }) => {
          const message = items[0]?.model?.[0] as Rec | undefined;
          const call = (
            Array.isArray(message?.content) ? message.content : []
          ).find((part: Rec) => part.type === "toolCall" && part.id === callId);
          const command = (call?.arguments as Rec | undefined)?.command;
          const urls =
            typeof command === "string" ? createdPrUrls(command, text) : [];
          if (urls.length) input.prsCreated?.(urls, since);
        })
        .catch(report("created_pr_read_failed"));
    if (input.replyFinished || input.sideReply) {
      const [answer, requests = []] = finalAnswer(publication) ?? [];
      if (
        answer !== undefined &&
        (latestAnswer === undefined || answer > latestAnswer)
      ) {
        latestAnswer = answer;
        input
          .sideReply?.(`${generation}-${answer}`)
          .catch(report("side_reply_stamp_failed"));
        const entry = publication.changes.find(
          (change) =>
            change.type === "entry" &&
            change.value.id === answer &&
            change.value.kind === "pi.assistant",
        );
        const message =
          entry?.type === "entry"
            ? (entry.value.model?.[0] as Rec | undefined)
            : undefined;
        const text = imageReplyText(message?.content);
        if (text?.includes("![") && !blocked())
          input.replyFinished?.(
            `${generation}-${answer}`,
            text,
            () => latestAnswer === answer && input.current() && !blocked(),
            requests,
          );
      }
    }
    if (reporter?.noteCommit(publication))
      queueMicrotask(() => void reporter.kick());
    queueMicrotask(() => void retrack());
  };
  const observation = harness.observeCommits({
    advance: committed,
    end: () => {},
  });
  return {
    track,
    retrack,
    stop() {
      observation.detach();
      // A deleted fork detaches before its parent's Harness stops the run.
      if (!input.root && runStart !== undefined && input.state().deleting) {
        input.events?.publish({
          type: "agent.finished",
          agent: cid,
          conversation: String(conversation.id),
          run: runStart,
          aborted: true,
        });
        runStart = undefined;
      }
      void live.stop();
    },
  };
}
