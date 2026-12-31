// Clear a conversation: a request waits until queued input has run, the queue
// is empty and reports are delivered; then the host rotates its storage
// (tryClear). Sends meanwhile are held, mirrored in
// conversations/<cid>/clear.json, and submitted in order to the fresh storage.
import type { QueuedAction } from "../../../shared/api/index";
import { randomBytes } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { runtime } from "./load.ts";
import type { Opened } from "./open.ts";
import { retirePath } from "../../../utils/trash-sweep";
import { modelStep } from "../../../utils";
import { slowSpan, WARNING } from "../../../observability";
import type { DurableHost } from "./host.ts";
import { taskQuestions } from "../../../extensions/plugins/own";
import { type Held, submitInput } from "./submission.ts";

export interface ClearState {
  held: Held[];
  /** The old storage is retired; only the held input remains to submit. */
  rotated: boolean;
  /** Archive key of the old storage (archive id "<cid>.clear-<key>"). */
  archive?: string;
}

/** Request a clear; null when the conversation is being deleted. */
export async function requestClear(
  host: DurableHost,
  cid: string,
): Promise<QueuedAction | null> {
  if (host.deleting(cid)) return null;
  if (typeof host.deps.load(cid, ["side_of"])?.side_of === "string")
    throw new Error("a side conversation cannot be cleared");
  await host.serial(cid, async () => {
    await host.open(cid);
    if (host.owners.get(cid)?.clear) return;
    const state = {
      held: [],
      rotated: false,
      archive: randomBytes(4).toString("hex"),
    };
    await writeClear(host, cid, state);
    const owner = host.owner(cid);
    owner.clear = state;
    owner.used();
    modelStep("AgentOwner", "ClearRequest", owner.trace);
  });
  void host.owners.get(cid)?.tryClear();
  return { id: cid, action: "clear", queued: host.isRunning(cid) };
}

export async function idle(
  { harness, conversation, registry }: Opened,
  clearing: boolean,
) {
  const { InboxDoc, LiveDoc } = await runtime();
  if (
    (await harness.snapshot(LiveDoc, conversation.id, context))?.run ||
    (await harness.snapshot(InboxDoc, conversation.id, context))?.items.length
  )
    return false;
  const { tasks } = await harness.inspect(context);
  if (!clearing) return !tasks.length;
  return !tasks.some(
    ({ record: { kind, state }, state: scheduled }) =>
      state.status !== "sleeping" &&
      scheduled.kind !== "blocked" &&
      !!taskQuestions(registry.snapshot().task(kind)),
  );
}

export async function readyToClear(handle: Opened, reported: boolean) {
  if (!(await idle(handle, true))) return false;
  if (handle.reporter !== null) {
    if (!reported) await handle.reporter.kick();
    if (!handle.reporter.caughtUp) return false;
  }
  return idle(handle, true);
}

export async function prepareClear(
  host: DurableHost,
  cid: string,
  handle: Opened,
  clear: ClearState,
) {
  host.deps.log("durable_clear", { cid, held: clear.held.length });
  host.deps.clearingSides?.(cid);
  await host.hooks.prepared(cid);
  for (const { record } of (await handle.harness.inspect(context)).tasks) {
    const handler = taskQuestions(handle.registry.snapshot().task(record.kind));
    if (handler && !handler.open(record))
      host.deps.log(
        "durable_answer_dropped",
        { cid, task: record.id },
        WARNING,
      );
  }
}

function clearPath(host: DurableHost, cid: string): string {
  return join(host.deps.dataDir, "conversations", cid, "clear.json");
}

/** Write clear.json, or remove it for null, after earlier writes. Each write
 * serializes the state it is given when it runs, never a stale copy. */
export function writeClear(
  host: DurableHost,
  cid: string,
  state: ClearState | null,
): Promise<void> {
  const path = clearPath(host, cid);
  const write = async () => {
    if (state === null) return unlink(path).catch(() => undefined);
    await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
    await rename(tmp, path);
  };
  const owner = host.owner(cid);
  const done = owner.writes.then(write);
  owner.writes = done.catch(() => undefined);
  return done;
}

function missing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
}

/** The conversation's clear state, read from clear.json on first open. */
export async function resumeClear(
  host: DurableHost,
  cid: string,
): Promise<ClearState | undefined> {
  const owner = host.owner(cid);
  let clear = owner.clear;
  if (clear === undefined) {
    const text = await slowSpan("clear_read_call", cid, () =>
      readFile(clearPath(host, cid), "utf8"),
    ).catch(missing);
    clear =
      text === undefined
        ? undefined
        : slowSpan("clear_parse", cid, () => JSON.parse(text) as ClearState);
    if (clear !== undefined) owner.clear = clear;
  }
  // Invariant: A clear stopped while archiving (its archive directory exists)
  // is finished before anything opens the partly moved old store.
  const kept = join(host.archive.root, `${cid}.clear-${clear?.archive}`);
  if (
    clear &&
    !clear.rotated &&
    (await slowSpan("clear_archive_stat_call", cid, () => stat(kept)).catch(
      missing,
    ))
  )
    await retireCleared(host, cid, clear);
  return clear;
}

/** Archive, then retire, the closed storage of a clear. */
export async function retireCleared(
  host: DurableHost,
  cid: string,
  clear: ClearState,
): Promise<void> {
  clear.archive ??= randomBytes(4).toString("hex");
  if (
    !(await host.keepStore(cid, "clear", `clear-${clear.archive}`, async () => {
      modelStep("StoreLifecycle", "Retire", host.storagePath(cid));
      await retirePath(join(host.storagePath(cid), ".."), host.deps.trashDir);
      return true;
    }))
  )
    throw new Error("the cleared history could not be retired");
  // The prompt names this archived transcript in home's data folder.
  host
    .home()
    ?.mirror(
      join(
        host.archive.root,
        `${cid}.clear-${clear.archive}`,
        "transcript.txt",
      ),
      host.deps.dataDir,
    );
  await writeClear(host, cid, { ...clear, rotated: true });
  clear.rotated = true;
}

/** Submit a rotated clear's held input to the fresh storage, then end it. */
export async function submitHeld(
  host: DurableHost,
  cid: string,
  clear: ClearState,
  opened: Opened,
): Promise<void> {
  const { conversation } = opened;
  const owner = host.owner(cid);
  // Invariant: A cleared conversation's fresh storage receives the input held
  // while the clear waited. A send during this loop joins it; one after the
  // clear ends submits directly. A cancel no longer edits the held list once
  // the old storage is retired (cancel in send.ts).
  while (clear.held.length) {
    const item = clear.held[0]!;
    const existing =
      !item.note &&
      host.deps.deliverNotes &&
      (await opened.storage.submissionByRequest(
        conversation.id,
        item.requestId,
        context,
      ));
    if (
      !existing &&
      (await submitInput(host, cid, opened, item, false)) === null
    )
      host.deps.log("durable_send_refused", {
        cid,
        request_id: item.requestId,
      });
    modelStep("AgentOwner", "SubmitHeld", owner.trace);
    owner.ended.throwIfAborted();
    clear.held.splice(clear.held.indexOf(item), 1);
  }
  owner.clear = undefined;
  await writeClear(host, cid, null);
}
