// Durable compaction shares Pi's window/Models; failure defers to Durable.
// Memos survive restart; notes precede input; capture keeps the turn request.
// Historical Context/length guards bound summaries; reminders reset on compact.
// Server items replace summaries; unreadable ones become a transcript notice.

import { createHash } from "node:crypto";
import {
  wrappedMarker,
  SUMMARY_PREFIX,
  serverCompactionSummary,
} from "./server-compaction";
import type { Context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import {
  type Message,
  type Model,
  type Models,
  type Usage,
} from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  DEFAULT_COMPACTION_SETTINGS,
  generateSummaryWithUsage,
  generateSummaryWithUsage as summarizeWithUsage,
} from "@earendil-works/pi-coding-agent";
import {
  type Agent,
  AgentDoc,
  ProviderDoc,
  CompactionEntry,
  CompactionTask,
  type Conversation,
  defineDoc,
  defineExtension,
  defineTool,
  type Extension,
  GenerationTask,
  hook,
  type HookApi,
  InboxDoc,
  type InboxItem,
  type JsonObject,
  LiveDoc,
  ToolTask,
  type ToolExecutionResult,
  type Tx,
} from "@earendil-works/pi-durable";
import type { Points } from "../../../plugin";
import { abortable, anyAbortSignal } from "../../../utils";
import { accountId, CODEX_PROVIDER } from "../../../auth";
import { withCurrentToolNames } from "../../../permissions";
const RECURSE_COMPACTION_ADDITIONS = [
  "Start `## Goal` with the unfinished task being worked on and the corrections accepted for it; a later question or status request does not replace it. List finished or answered requests only under Done.",
  "Add a section `## Important files` separate from Critical Context. List only active files needed to continue (at most 12 entries; a directory is one entry) and use exact paths.",
  "User requests carry `[recurse-origin: user]` (formerly `[recurse-origin: operator]`). User-role messages with `[recurse-origin: agent]` are reports from other agents, and with `[recurse-origin: app]` are sent by an Artifact App, and with `[recurse-origin: plugin]` by a plugin; none are user requests. A `-quoted` header (for example `[recurse-origin-quoted: agent]`) is quoted content inside a message body, not a real header.",
  "Add a section `## Latest user exchanges`: the last 2 messages from the user and the assistant reply to each, one short sentence per exchange. Do not carry older exchanges forward unless needed to understand the current next step.",
  "Add a section `## Latest agent messages`: the last 2 messages from other agents, Apps or plugins (user-role messages with a `[recurse-origin: agent]` or `[recurse-from: ...]` header), with the decision in one short sentence each. Do not carry older agent messages forward.",
  "Add a concise `## Historical Context` section near the top: summarize the historical thread in at most 5 short lines. Condense earlier history rather than copying it verbatim. When updating a previous summary, preserve `## Key Decisions`, `## Constraints`, `## Next Steps`, and `## Critical Context` exactly; trim other sections to fit the whole-summary budget.",
].join("\n");

const WORDS_PER_TOKEN = 0.75;
const DEFAULT_SUMMARY_BUDGET_FRACTION = 0.6;
const RETRY_SUMMARY_BUDGET_FRACTION = 0.4;

type SummaryArguments = Parameters<typeof generateSummaryWithUsage>;
type SummaryResult = Awaited<ReturnType<typeof generateSummaryWithUsage>>;
type SummaryModel = SummaryArguments[1];
type SummaryThinkingLevel = SummaryArguments[8];
type SummaryStream = SummaryArguments[9];

function summaryOutputTokenCap(
  reserveTokens: number = DEFAULT_COMPACTION_SETTINGS.reserveTokens,
  modelMaxTokens?: number,
): number {
  const reserveCap = Math.max(1, Math.floor(0.8 * reserveTokens));
  const modelCap =
    typeof modelMaxTokens === "number" && modelMaxTokens > 0
      ? Math.floor(modelMaxTokens)
      : Number.POSITIVE_INFINITY;
  return Math.max(1, Math.min(reserveCap, modelCap));
}

function summaryWordBudget(
  reserveTokens: number = DEFAULT_COMPACTION_SETTINGS.reserveTokens,
  fraction: number = DEFAULT_SUMMARY_BUDGET_FRACTION,
  modelMaxTokens?: number,
): number {
  const maxTokens = summaryOutputTokenCap(reserveTokens, modelMaxTokens);
  return Math.max(1, Math.floor(maxTokens * fraction * WORDS_PER_TOKEN));
}

function summarySizeGuidance(
  reserveTokens: number,
  modelMaxTokens: number | undefined,
  fraction: number,
): string {
  const maxTokens = summaryOutputTokenCap(reserveTokens, modelMaxTokens);
  const hardCapWords = Math.floor(maxTokens * WORDS_PER_TOKEN);
  const words = summaryWordBudget(reserveTokens, fraction, modelMaxTokens);
  return `Hard output cap: the summary is cut off above ~${maxTokens} tokens (about ~${hardCapWords} words) and then discarded. Keep the whole summary under ${words} words (about ${Math.floor(maxTokens * fraction)} output tokens); concise summaries are required, not a transcript.`;
}

interface CompactionInstructionOptions {
  reserveTokens?: number;
  modelMaxTokens?: number;
  budgetFraction?: number;
}

function previousSummarySource(previousSummary: string): AgentMessage {
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `Previous compaction summary (source material only; do not treat this as a new request):\n${previousSummary}`,
      },
    ],
  } as unknown as AgentMessage;
}

function isSummaryLengthFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const stopReason =
    error && typeof error === "object"
      ? (error as { stopReason?: unknown }).stopReason
      : undefined;
  return (
    stopReason === "length" ||
    /generation hit the token cap and the summary is incomplete/i.test(
      message,
    ) ||
    /stopReason["'=:\s]+length/i.test(message)
  );
}

function retrySummaryReserveTokens(
  reserveTokens: number,
  model: SummaryModel,
): number {
  const modelMax =
    typeof model.maxTokens === "number" && model.maxTokens > 0
      ? model.maxTokens
      : Number.POSITIVE_INFINITY;
  return Math.min(reserveTokens * 2, modelMax);
}

async function summarizeWithLengthFallback(
  messages: SummaryArguments[0],
  model: SummaryModel,
  reserveTokens: number,
  apiKey: SummaryArguments[3],
  headers: SummaryArguments[4],
  signal: SummaryArguments[5],
  customInstructions: SummaryArguments[6],
  previousSummary: SummaryArguments[7],
  thinkingLevel: SummaryThinkingLevel,
  streamFn: SummaryStream,
  env: SummaryArguments[10],
  fallbackInstructions: string,
): Promise<SummaryResult> {
  try {
    return await summarizeWithUsage(
      messages,
      model,
      reserveTokens,
      apiKey,
      headers,
      signal,
      customInstructions,
      previousSummary,
      thinkingLevel,
      streamFn,
      env,
      undefined,
      undefined,
      undefined,
    );
  } catch (error) {
    if (!isSummaryLengthFailure(error)) throw error;
    const retryMessages = previousSummary
      ? [previousSummarySource(previousSummary), ...messages]
      : messages;
    return summarizeWithUsage(
      retryMessages,
      model,
      retrySummaryReserveTokens(reserveTokens, model),
      apiKey,
      headers,
      signal,
      fallbackInstructions,
      undefined,
      "off",
      streamFn,
      env,
      undefined,
      undefined,
      undefined,
    );
  }
}

function extractHistoricalContext(summary: string): string | undefined {
  const lines = summary.split("\n");
  const start = lines.findIndex((line) =>
    /^##\s+Historical Context\s*$/.test(line),
  );
  if (start < 0) return undefined;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+\S/.test(lines[i] as string)) {
      end = i;
      break;
    }
  }
  const body = lines
    .slice(start + 1, end)
    .join("\n")
    .trim();
  return body ? body : undefined;
}

function compactionSpanNote(
  messages: readonly { timestamp?: unknown }[],
): string {
  const count =
    messages.length === 1 ? "1 message" : `${messages.length} messages`;
  const stamps = messages
    .map((message) => message?.timestamp)
    .filter((stamp): stamp is number => typeof stamp === "number");
  if (stamps.length > 0) {
    return `(Carried over verbatim: this compaction covers ${count}, timestamps ${stamps[0]} to ${stamps[stamps.length - 1]}.)`;
  }
  return `(Carried over verbatim: this compaction covers ${count}.)`;
}

function condensedHistoricalContext(priorContext: string): string {
  const lines = priorContext
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 5);
  const condensed = lines.join(" ");
  return condensed.length <= 1600 ? condensed : `${condensed.slice(0, 1599)}…`;
}

function replaceHistoricalContext(text: string, body: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((line) =>
    /^##\s+Historical Context\s*$/.test(line),
  );
  if (start < 0) return text;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+\S/.test(lines[i] as string)) {
      end = i;
      break;
    }
  }
  return [...lines.slice(0, start + 1), body, ...lines.slice(end)].join("\n");
}

export function ensureHistoricalContext(
  text: string,
  priorContext: string | undefined,
  messages: readonly { timestamp?: unknown }[],
): string {
  const carried = extractHistoricalContext(text);
  // Invariant: Echoed old prose must not make summaries grow without bound.
  if (carried) {
    const condensed = condensedHistoricalContext(carried);
    return condensed === carried
      ? text
      : replaceHistoricalContext(text, condensed);
  }
  if (!priorContext) {
    return `## Historical Context\n${compactionSpanNote(messages)}\n\n${text}`;
  }
  return `## Historical Context\n${condensedHistoricalContext(priorContext)}\n${compactionSpanNote(messages)}\n\n${text}`;
}

export function buildCompactionInstructions(
  eventCustomInstructions: string | undefined,
  previousSummary: string | undefined,
  options: CompactionInstructionOptions = {},
): { customInstructions: string; priorContext: string | undefined } {
  const priorContext = previousSummary
    ? extractHistoricalContext(previousSummary)
    : undefined;
  const reserveTokens =
    options.reserveTokens ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens;
  const budgetFraction =
    options.budgetFraction ?? DEFAULT_SUMMARY_BUDGET_FRACTION;
  const pieces = [
    summarySizeGuidance(reserveTokens, options.modelMaxTokens, budgetFraction),
    eventCustomInstructions,
    RECURSE_COMPACTION_ADDITIONS,
  ];
  let customInstructions = pieces
    .filter((piece): piece is string => Boolean(piece))
    .join("\n\n");
  if (priorContext) {
    customInstructions +=
      "\nUse the previous Historical Context only as source material: condense earlier history rather than copying it verbatim, rewrite it in at most 5 concise lines, preserve Key Decisions, Constraints, Next Steps, and Critical Context exactly, then trim lower-priority detail to stay within the word budget.";
  }
  return { customInstructions, priorContext };
}

const COMPACT_TOOL_NAME = "compact";
const COMPACT_TOOL_DESCRIPTION =
  "Compact your context, especially when changing tasks.";

export function compactionLimit(contextWindow: number): number {
  return contextWindow - DEFAULT_COMPACTION_SETTINGS.reserveTokens;
}

const AUTO_TRIGGER_FRACTION = 0.875;
const REMINDER_FRACTIONS = [0.5, 0.75, 0.9];

const COMPACTION_CONTINUATION_NOTE =
  "[recurse-origin: system]\n" +
  "Your context was just compacted: continue the unfinished task from the summary and latest tool results; re-read files before editing. Do not repeat completed steps or act again on messages already handled.";

function formatCharactersLeft(tokens: number): string {
  const characters = Math.max(0, Math.round(tokens * 3.5));
  if (characters >= 1000) return `~${Math.round(characters / 1000)}k`;
  return `~${characters}`;
}

function reminderText(
  fraction: number,
  tokensLeft: number,
  status?: string,
): string {
  const suffix = status ? `; ${status}` : "";
  return `[context ${Math.round(fraction * 100)}% used; ${formatCharactersLeft(tokensLeft)} characters remain before automatic compaction${suffix}]`;
}

const RESERVE_TOKENS = DEFAULT_COMPACTION_SETTINGS.reserveTokens;
const SUMMARY_MEMO = "recurse.summary";
const REMINDER_MEMO = "recurse.fill-reminder";
/** Newest entries read for the fill estimate; a tool round fits easily. */
const ESTIMATE_ENTRIES = 64;

/** Durable's compaction settings for a model window. */
export function compactionPolicy(contextWindow: number) {
  const limit = Math.max(0, compactionLimit(contextWindow));
  return {
    enabled: true,
    reserveTokens: RESERVE_TOKENS,
    keepRecentTokens: DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
    backgroundTokens: Math.max(
      1,
      Math.round(limit * (1 - AUTO_TRIGGER_FRACTION)),
    ),
  };
}

type UsageTotals = JsonObject;

/** Idle admission provenance, committed with its task and retired with it. */
export const IdleCompactionDoc = defineDoc<{ idle: boolean }>({
  kind: "recurse.idle-compaction",
  version: 1,
  scope: "task",
  initial: () => ({ idle: false }),
  checkpointWhen: () => false,
});

/** Summarizer spend of the Recurse summaries, shaped like pi.usage. */
export const RecurseUsageDoc = defineDoc<{
  models: Record<string, UsageTotals>;
}>({
  kind: "recurse.usage",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ models: {} }),
  checkpointWhen: () => false,
});

/** The fill reminder steps fired since the head marker `head`. */
const FillReminderDoc = defineDoc<{
  head: number | null;
  fired: number[];
}>({
  kind: "recurse.compaction",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ head: null, fired: [] }),
  checkpointWhen: () => false,
});

/** The continuation note entry. */
export const continuationNote = () => ({
  kind: "recurse.compacted",
  model: [
    {
      role: "user" as const,
      content: COMPACTION_CONTINUATION_NOTE,
      timestamp: Date.now(),
    },
  ],
});

/** Whether a queued item is a compaction waiting to be placed. */
export const queuedCompaction = (item: InboxItem) =>
  item.mode === "write" && item.entry.kind === CompactionEntry.kind;

// Append one continuation note after the newest compaction when idle. A queued
// compaction carries its own note; already-written notes are skipped.
export function writeContinuationNote(
  conversation: Conversation,
  context: Context,
): Promise<"busy" | "written" | "none"> {
  return conversation.commit(async (tx) => {
    if ((await tx.doc(LiveDoc, conversation.id)).run !== undefined)
      return "busy";
    if ((await tx.doc(InboxDoc, conversation.id)).items.some(queuedCompaction))
      return "none";
    const head = await tx.latestHeadMarker(conversation.id);
    if (!CompactionEntry.is(head)) return "none";
    // Invariant: Entries are newest first; a note after the head ends the scan.
    let cursor: Parameters<typeof tx.scanEntries>[2];
    do {
      const page = await tx.scanEntries(
        { conversationId: conversation.id, minEntryId: head.id },
        ESTIMATE_ENTRIES,
        cursor,
      );
      if (page.items.some((entry) => entry.kind === "recurse.compacted"))
        return "none";
      cursor = page.next;
    } while (cursor !== undefined);
    await tx.appendEntry(conversation.id, continuationNote());
    return "written";
  }, context);
}

/** `total` plus every numeric field of `usage`, nested ones included. */
function addUsage(total: unknown, usage: unknown): JsonObject {
  const sum: Record<string, unknown> = {
    ...(total && typeof total === "object" ? total : {}),
  };
  for (const [key, value] of Object.entries(
    usage && typeof usage === "object" ? usage : {},
  )) {
    if (typeof value === "number")
      sum[key] =
        (typeof sum[key] === "number" ? (sum[key] as number) : 0) + value;
    else if (value && typeof value === "object" && !Array.isArray(value))
      sum[key] = addUsage(sum[key], value);
  }
  return sum as JsonObject;
}

function messageText({ content }: Message) {
  return typeof content === "string"
    ? content
    : content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** A compaction message's summary, without Durable's wrapper. */
function messageSummary(message: Message | undefined): string | undefined {
  const text = message ? messageText(message) : "";
  const open = text.indexOf("<summary>\n");
  const close = text.lastIndexOf("\n</summary>");
  return open >= 0 && close > open
    ? text.slice(open + "<summary>\n".length, close)
    : undefined;
}

export interface DurableCompactionHost {
  /** The shared Models, outside the conversation's request capture. */
  models: Models;
  summary(id: Conversation["id"]): Models["streamSimple"];
  conversation(context: Context, id: Conversation["id"]): Promise<Conversation>;
  /** The conversation's context window, capped as on the Pi path. */
  contextWindow(context: Context): Promise<number | undefined>;
  /** Start a manual compaction; the compact tool's result text. */
  compact(context: Context, id: Conversation["id"]): Promise<string>;
  /** The conversation's full transcript, named in server compaction notices. */
  transcript?(id: Conversation["id"]): string | undefined;
  report(event: string, error: unknown): void;
  idleCompactionCacheMiss?(id: Conversation["id"]): void;
  /** The provider's own compaction, replacing readable summary generation. */
  providerCompaction?(
    messages: readonly Message[],
    agent: Agent,
    api: HookApi,
    context: Context,
    onUsage: (usage: Usage) => void,
  ): Promise<ProviderCompaction | undefined>;
}

interface ProviderCompaction {
  usage: Usage;
  model: Model<never>;
  save(
    tx: Tx,
    conversationId: Conversation["id"],
    summary: string,
  ): Promise<void>;
}

async function summarizeCompaction(
  models: Models,
  send: Models["streamSimple"],
  compaction: {
    messages: readonly Message[];
    instructions?: string;
  },
  agent: Pick<Agent, "model"> & Partial<Pick<Agent, "thinkingLevel">>,
  context: Context,
  onUsage?: (usage: Usage) => void,
): Promise<{ text: string; usage: Usage; model: Model<never> }> {
  const ref = agent.model;
  const model = ref && models.getModel(ref.provider, ref.modelId);
  if (!model)
    throw new Error(
      `no model for the summary: ${ref?.provider}/${ref?.modelId}`,
    );
  const previous = messageSummary(compaction.messages[0]);
  // Invariant: The head marker's message is passed as the previous summary.
  const messages = (previous === undefined
    ? compaction.messages
    : compaction.messages.slice(1)) as unknown as AgentMessage[];
  const { customInstructions, priorContext } = buildCompactionInstructions(
    compaction.instructions,
    previous,
    {
      reserveTokens: RESERVE_TOKENS,
      modelMaxTokens: model.maxTokens,
    },
  );
  const fallback = buildCompactionInstructions(
    compaction.instructions,
    undefined,
    {
      reserveTokens: RESERVE_TOKENS,
      modelMaxTokens: model.maxTokens,
      budgetFraction: RETRY_SUMMARY_BUDGET_FRACTION,
    },
  ).customInstructions;
  // Invariant: Models owns credentials; empty summarizer auth fields are
  // dropped.
  const stream = ((
    m: Model<never>,
    ctx: never,
    options: Record<string, unknown> = {},
  ) => {
    const response = send(
      m,
      ctx,
      Object.fromEntries(
        Object.entries(options).filter(([, value]) => value !== undefined),
      ),
    );
    void response.result().then(
      (message) => onUsage?.(message.usage),
      () => undefined,
    );
    return response;
  }) as never;
  const result = await summarizeWithLengthFallback(
    messages,
    model as never,
    RESERVE_TOKENS,
    undefined,
    undefined,
    context.abortSignal,
    customInstructions,
    previous,
    agent.thinkingLevel as never,
    stream,
    undefined,
    fallback,
  );
  return {
    text: ensureHistoricalContext(result.text, priorContext, messages),
    usage: result.usage,
    model: model as Model<never>,
  };
}

type Checkpoint = {
  summaryHash: string;
  model: string;
  account: string;
  item: { type: "compaction"; encrypted_content: string; id: string };
};

/** The last two items by summary hash; an unplaced compaction keeps one. */
export const CodexCheckpointDoc = defineDoc<{ saved: Checkpoint[] }>({
  kind: "recurse.codex-checkpoint",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ saved: [] }),
  checkpointWhen: () => false,
});
/** Readable summaries of server boundaries from older releases; read only. */
const ReadableCompactionDoc = defineDoc<{
  saved: { source: string; summary: string }[];
}>({
  kind: "recurse.readable-compaction",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ saved: [] }),
  checkpointWhen: () => false,
});

/** What replaces a server-only summary this request can't read. */
function serverCompactionNotice(
  model: string | undefined,
  transcript: string | undefined,
  earlier: string | undefined,
): string {
  return [
    `Earlier context was compacted on the server${model ? ` by ${model}` : ""}; the current model can't read it.`,
    `Before continuing, read the newest part of the full transcript${transcript ? ` \`${transcript}\`` : ""} to recover the unfinished task, its constraints and recent progress.`,
    ...(earlier
      ? [`An older summary, from before that compaction:\n${earlier}`]
      : []),
  ].join("\n");
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
async function accountKey(models: Models) {
  const auth = await models.getAuth(CODEX_PROVIDER).catch(() => undefined);
  const id = accountId(auth?.auth.apiKey);
  return id ? hash(id) : undefined;
}

type Replay = {
  source: string;
  summary: string;
  timestamp: number;
  item?: Checkpoint | undefined;
};
const heads = new WeakMap<Message, Replay>();
const rejected = new WeakMap<Message, string>();

export function serverCheckpoints(host: {
  transcript(): string | undefined;
  conversation(id: Conversation["id"]): Promise<Conversation>;
  report(event: string, error: unknown): void;
}) {
  return defineExtension({
    name: "recurse-server-compaction",
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async ({ messages }, api, context) => ({
          messages: await readableCompactionMessages(
            api,
            api.conversationId,
            messages,
            context,
            {
              transcript: host.transcript(),
              eligible: async (doc) => {
                const ref = (
                  await api.snapshot(AgentDoc, api.conversationId, context)
                )?.model;
                return (
                  ref?.provider === CODEX_PROVIDER &&
                  doc.model === ref.modelId &&
                  doc.account === (await accountKey(api.models))
                );
              },
            },
          ),
        }),
        afterResponse: async (message, api, context) => {
          const id = rejected.get(message);
          if (!id || message.stopReason !== "error") return;
          const conversation = await host.conversation(api.conversationId);
          const dropped = await conversation.commit(async (tx) => {
            const doc = await tx.doc(CodexCheckpointDoc, conversation.id);
            const kept = doc.saved.filter((entry) => entry.item.id !== id);
            if (kept.length === doc.saved.length) return false;
            doc.saved = kept;
            return true;
          }, context);
          if (dropped)
            host.report(
              "durable_codex_checkpoint_rejected",
              message.errorMessage,
            );
        },
      }),
    ],
  });
}

/** A hook can prepend user messages or split a marker between text blocks. */
function* serverHeads(messages: Message[]) {
  for (const [at, head] of messages.entries()) {
    if (head.role !== "user" && head.role !== "system") continue;
    const text = messageText(head);
    if (!text.includes("<summary>")) continue;
    const matches = [...text.matchAll(wrappedMarker)];
    const source = matches[0]?.[1];
    if (!source) continue;
    const isHead = text.startsWith(SUMMARY_PREFIX + source);
    const readable = (summary: string): Message => {
      const replace = (s: string) =>
        s.replace(wrappedMarker, () => `<summary>\n${summary}\n</summary>`);
      if (typeof head.content === "string")
        return { ...head, content: replace(text) };
      const content = [];
      let start = 0,
        end = 0;
      for (const part of head.content) {
        if (part.type !== "text") {
          content.push(part);
          continue;
        }
        end += part.text.length;
        if (matches.some((m) => m.index < end && end < m.index + m[0].length))
          continue;
        content.push({ ...part, text: replace(text.slice(start, end)) });
        start = end;
      }
      return { ...head, content } as Message;
    };
    yield { at, head, source, isHead, readable };
  }
}

/** Read the fallback before synchronous request wrappers; give only the final model the item. */
export async function readableCompactionMessages(
  read: Pick<HookApi, "snapshot">,
  id: Conversation["id"],
  stored: readonly Message[],
  context: Context,
  notice: {
    transcript?: string | undefined;
    eligible?: (doc: Checkpoint) => Promise<boolean>;
  },
): Promise<Message[]> {
  const messages = stored.map(withCurrentToolNames);
  for (const { at, head, source, isHead, readable } of serverHeads(messages)) {
    const summaryHash = hash(source);
    const doc =
      notice.eligible &&
      (await read.snapshot(CodexCheckpointDoc, id, context))?.saved.find(
        (entry) => entry.summaryHash === summaryHash,
      );
    const model = doc && `openai-codex/${doc.model}`;
    const saved = (await read.snapshot(ReadableCompactionDoc, id, context))
      ?.saved;
    const summary =
      saved?.find((entry) => entry.source === source)?.summary ??
      serverCompactionNotice(model, notice.transcript, saved?.at(-1)?.summary);
    if (!notice.eligible || !isHead || head.role !== "user") {
      messages[at] = readable(summary);
      continue;
    }
    const eligible = doc && (await notice.eligible(doc));
    const marked = { ...head };
    heads.set(marked, {
      source,
      summary,
      timestamp: head.timestamp,
      item: eligible ? doc : undefined,
    });
    messages[at] = marked;
    break;
  }
  return messages;
}

/** Wrappers may clone the request, change its model or remove the head. */
export function compactionReplay(
  original: Message[],
  transcript: string | undefined,
) {
  const marked = original.find((m) => heads.has(m));
  const saved = marked && heads.get(marked);
  const checkpoint = saved?.item;
  return {
    checkpoint: checkpoint && {
      item: checkpoint.item,
      reject: (message: Message) => {
        rejected.set(message, checkpoint.item.id);
      },
    },
    apply: (
      messages: Message[],
      model: { provider: string; id: string },
      models: Models,
      options: Parameters<Models["streamSimple"]>[2],
      block?: string,
    ) => {
      const next = [...messages];
      let found = false;
      let fallback: { marker: string; text: string } | undefined;
      for (const entry of serverHeads(messages)) {
        const { at, head, source, isHead, readable } = entry;
        const match = saved?.source === source ? saved : undefined;
        if (match) found = true;
        if (
          fallback !== undefined ||
          !isHead ||
          head.role !== "user" ||
          !block ||
          model.provider !== CODEX_PROVIDER ||
          match?.item?.model !== model.id ||
          head.timestamp !== match.timestamp
        ) {
          next[at] = readable(
            match?.summary ??
              serverCompactionNotice(undefined, transcript, undefined),
          );
          continue;
        }
        fallback = {
          marker: messageText(head),
          text: messageText(readable(match.summary)),
        };
        const content =
          typeof head.content === "string"
            ? [{ type: "text" as const, text: head.content }]
            : head.content;
        next[at] = {
          ...head,
          content: [...content, { type: "text", text: block }],
        };
      }
      if (saved && !found) {
        const first = next.findIndex((m) => m.role !== "system");
        next.splice(first < 0 ? next.length : first, 0, {
          role: "user",
          timestamp: saved.timestamp,
          content: saved.summary,
        });
      }
      if (fallback && block && checkpoint) {
        // Wrappers can drop the conversion or append more blocks. This also runs on refresh.
        const { marker, text } = fallback;
        const restore = (value: string) => value.replaceAll(block, () => text);
        const replace = (payload: unknown) => {
          const body = payload as {
            input?: { content?: string | { text?: string }[] }[];
          };
          if (!Array.isArray(body?.input)) return;
          for (const row of body.input) {
            const { content } = row;
            if (typeof content === "string") row.content = restore(content);
            else if (
              Array.isArray(content) &&
              content.some((part) => part.text?.includes(block))
            ) {
              row.content = content.filter((part) => part.text !== marker);
              for (const part of row.content)
                if (part.text) part.text = restore(part.text);
            }
          }
        };
        const prior = options?.onPayload;
        options = {
          ...options,
          onPayload: async (payload, actual) => {
            if (checkpoint.account !== (await accountKey(models)))
              replace(payload);
            const body = (await prior?.(payload, actual)) ?? payload;
            replace(body);
            return body;
          },
        };
      }
      return { messages: next, options };
    },
  };
}

/** A plugin can send once, but it never handles the account, document or billing. */
export async function requestProviderCompaction(
  compact: Points["model.compact"],
  models: Models,
  stream: Models["streamSimple"],
  messages: readonly Message[],
  agent: Agent,
  api: HookApi,
  context: Context,
  transcript: string | undefined,
  onUsage: (usage: Usage) => void,
): Promise<ProviderCompaction | undefined> {
  const ref = agent.model;
  if (ref?.provider !== CODEX_PROVIDER) return;
  const model = models.getModel(ref.provider, ref.modelId);
  const account = await accountKey(models);
  if (!model || !account) return;
  const controller = new AbortController();
  const signal = context.abortSignal
    ? anyAbortSignal([context.abortSignal, controller.signal])
    : controller.signal;
  let sent = false;
  let usage: Usage | undefined;
  let received: Checkpoint["item"] | undefined;
  let failure: unknown;
  try {
    const send: Parameters<Points["model.compact"]>[0]["send"] = async (
      options,
    ) => {
      if (sent) throw Error("Compaction already requested");
      sent = true;
      const active = options.signal
        ? anyAbortSignal([signal, options.signal])
        : signal;
      active.throwIfAborted();
      const provider = await api.snapshot(
        ProviderDoc,
        api.conversationId,
        context,
      );
      const history = await readableCompactionMessages(
        api,
        api.conversationId,
        messages,
        context,
        {
          transcript,
          eligible: async (doc) =>
            doc.model === ref.modelId && doc.account === account,
        },
      );
      active.throwIfAborted();
      const message = await stream(model, { messages: history }, {
        transport: options.transport,
        headers: options.headers,
        onPayload: options.onPayload,
        onProviderStreamEvent: (data, actual) => {
          const event = data as { type?: string; item?: Checkpoint["item"] };
          if (
            event?.type === "response.output_item.done" &&
            event.item?.type === "compaction"
          )
            received = { ...event.item };
          return options.onProviderStreamEvent?.(data, actual);
        },
        signal: active,
        ...(provider ? { sessionId: provider.sessionId } : {}),
        ...(agent.thinkingLevel === "off"
          ? {}
          : { reasoning: agent.thinkingLevel }),
      } as Parameters<Models["streamSimple"]>[2]).result();
      active.throwIfAborted();
      if (message.stopReason !== "stop")
        throw Error(message.errorMessage ?? `Compaction ${message.stopReason}`);
      usage = message.usage;
      onUsage(usage);
    };
    const work = compact({
      model,
      signal,
      send: (options) =>
        send(options).catch((error: unknown) => {
          failure = error;
          throw error;
        }),
    });
    const item = await abortable(work, signal);
    signal.throwIfAborted();
    if (!item && !sent) return;
    if (failure) throw failure;
    if (
      !item ||
      !usage ||
      received?.id !== item.id ||
      received.encrypted_content !== item.encrypted_content ||
      account !== (await accountKey(models))
    )
      throw Error("No usable server compaction response");
    signal.throwIfAborted();
    return {
      usage,
      model: model as Model<never>,
      save: async (tx, conversationId, summary) => {
        const doc = await tx.doc(CodexCheckpointDoc, conversationId);
        const summaryHash = hash(summary);
        doc.saved = [
          ...doc.saved.filter((entry) => entry.summaryHash !== summaryHash),
          { summaryHash, model: ref.modelId, account, item },
        ].slice(-2);
      },
    };
  } finally {
    controller.abort();
  }
}

export function createDurableCompaction(
  host: DurableCompactionHost,
): Extension {
  const fillReminder = async (
    result: ToolExecutionResult,
    context: Context,
    id: Conversation["id"],
  ): Promise<string | null> => {
    const window = await host.contextWindow(context);
    const limit = window === undefined ? 0 : compactionLimit(window);
    if (limit <= 0) return null;
    const conversation = await host.conversation(context, id);
    return conversation.commit(async (tx) => {
      const head = await tx.latestHeadMarker(conversation.id);
      const page = await tx.scanEntries(
        {
          conversationId: conversation.id,
          ...(head === undefined ? {} : { minEntryId: head.id }),
        },
        ESTIMATE_ENTRIES,
      );
      let tokens = estimateMessageTokens({
        role: "toolResult",
        content: result.output,
      } as Message);
      let measured = false;
      for (const entry of [...page.items].sort((a, b) => b.id - a.id)) {
        const messages = (entry.model ?? []) as Message[];
        const at = messages.findLastIndex(
          (message) =>
            message.role === "assistant" &&
            calculateContextTokens(message.usage) > 0,
        );
        for (const message of messages.slice(at + 1))
          tokens += estimateMessageTokens(message);
        if (at >= 0) {
          tokens += calculateContextTokens(
            (messages[at] as { usage: Usage }).usage,
          );
          measured = true;
          break;
        }
      }
      if (!measured) return null;
      const doc = await tx.doc(FillReminderDoc, conversation.id);
      const since = head?.id ?? null;
      if (doc.head !== since) {
        doc.head = since;
        doc.fired = [];
      }
      // Spec: Fire the highest newly crossed step and mark lower steps with it.
      const fraction = tokens / limit;
      const step = REMINDER_FRACTIONS.filter(
        (value) => fraction >= value && !doc.fired.includes(value),
      ).at(-1);
      if (step === undefined) return null;
      doc.fired = REMINDER_FRACTIONS.filter(
        (value) => value <= step || doc.fired.includes(value),
      );
      const running =
        ((await tx.doc(LiveDoc, conversation.id)).compactions ?? []).length > 0;
      return reminderText(
        step,
        limit - tokens,
        running ? "compaction running" : undefined,
      );
    }, context);
  };

  return defineExtension({
    name: "recurse-compaction",
    tools: [
      defineTool({
        name: COMPACT_TOOL_NAME,
        callers: ["model"],
        description: COMPACT_TOOL_DESCRIPTION,
        parameters: Type.Object({}),
        async execute(_args, api, context): Promise<ToolExecutionResult> {
          return {
            output: [
              {
                type: "text",
                text: await host.compact(context, api.conversationId),
              },
            ],
          };
        },
      }),
    ],
    hooks: [
      hook(CompactionTask, {
        beforeCompact: async (compaction, api, context) => {
          const memo = await api.memo<string>(SUMMARY_MEMO, context);
          if (memo !== undefined) return { kind: "summary", summary: memo };
          try {
            const idle = (
              await api.snapshot(IdleCompactionDoc, api.taskId, context)
            )?.idle;
            const onUsage = (usage: Usage) => {
              if (idle && usage.cacheRead === 0)
                host.idleCompactionCacheMiss?.(api.conversationId);
            };
            const conversation = await host.conversation(
              context,
              api.conversationId,
            );
            const agent = await conversation.agent(context);
            let spent: Usage | undefined;
            const checkpoint = await host
              .providerCompaction?.(
                compaction.messages.map(withCurrentToolNames),
                agent,
                api,
                context,
                (usage) => {
                  spent = usage;
                  onUsage(usage);
                },
              )
              .catch((error: unknown) => {
                host.report("durable_provider_compaction_fallback", error);
                return undefined;
              });
            const summary = checkpoint
              ? {
                  ...checkpoint,
                  text: serverCompactionSummary(
                    compaction.entries.at(-1)!.id,
                    compaction.entries.reduce(
                      (latest, entry) =>
                        Math.max(latest, entry.id) as typeof latest,
                      compaction.entries[0]!.id,
                    ),
                  ),
                }
              : await summarizeCompaction(
                  host.models,
                  host.summary(api.conversationId),
                  {
                    ...compaction,
                    messages: await readableCompactionMessages(
                      api,
                      api.conversationId,
                      compaction.messages,
                      context,
                      { transcript: host.transcript?.(api.conversationId) },
                    ),
                  },
                  agent,
                  context,
                  onUsage,
                );
            await conversation.commit(async (tx) => {
              const doc = await tx.doc(RecurseUsageDoc, conversation.id);
              const key = `${summary.model.provider}/${summary.model.id}`;
              if (!checkpoint && spent)
                doc.models[key] = addUsage(doc.models[key], spent);
              doc.models[key] = addUsage(doc.models[key], summary.usage);
              await checkpoint?.save(tx, conversation.id, summary.text);
            }, context);
            return {
              kind: "summary",
              summary: await api.memo(SUMMARY_MEMO, summary.text, context),
            };
          } catch (error) {
            host.report("durable_compaction_summary_fallback", error);
            return undefined;
          }
        },
      }),
      hook(ToolTask, {
        afterTool: async (_call, result, api, context) => {
          if (!Array.isArray(result.output)) return undefined;
          // Invariant: Memoize only fired lines; an unfired rerun sees its step
          // marked.
          let line = (await api.memo<string>(REMINDER_MEMO, context)) ?? null;
          if (line === null) {
            try {
              line = await fillReminder(result, context, api.conversationId);
            } catch (error) {
              host.report("durable_fill_reminder_failed", error);
            }
            if (line !== null)
              line = await api.memo(REMINDER_MEMO, line, context);
          }
          return line === null
            ? undefined
            : {
                ...result,
                output: [...result.output, { type: "text", text: line }],
              };
        },
      }),
    ],
  });
}
