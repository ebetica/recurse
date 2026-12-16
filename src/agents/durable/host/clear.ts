// Clear a conversation: a request waits until queued input has run, the queue
// is empty and reports are delivered; then the host rotates its storage
// (maybeRotate). Sends meanwhile are held, mirrored in
// conversations/<cid>/clear.json, and submitted in order to the fresh storage.
import type { QueuedAction } from "../../../shared/api/index";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { closeHarness } from "./close.ts";
import { runtime } from "./load.ts";
import type { Opened } from "./open.ts";
import { retirePath } from "../../../utils/trash-sweep";
import { modelStep } from "../../../utils";
import { slowSpan } from "../../../observability/slow-span";
import { isDirectory } from "../archive.ts";
import type { DurableHost } from "./host.ts";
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
    if (host.clears.has(cid)) return;
    const state = {
      held: [],
      rotated: false,
      archive: randomBytes(4).toString("hex"),
    };
    await writeClear(host, cid, state);
    host.clears.set(cid, state);
  });
  void host.maybeRotate(cid);
  return { id: cid, action: "clear", queued: host.isRunning(cid) };
}

// Rotate requested clear only when idle, queue empty and reports delivered.
// Failed close keeps storage for retry. Report passes must not kick reporting
// again, or each pass would trigger the next forever.
export async function maybeRotate(
  host: DurableHost,
  cid: string,
  reported: boolean,
  reopen: () => Promise<Opened>,
): Promise<void> {
  const clear = host.clears.get(cid);
  const opened = host.opened.get(cid);
  if (
    clear === undefined ||
    clear.rotated ||
    opened === undefined ||
    host.rotating.has(cid) ||
    host.closing ||
    host.deleting(cid)
  )
    return;
  const handle = await opened.catch(() => null);
  if (handle === null || !handle.ready) return;
  const { InboxDoc, LiveDoc } = await runtime();
  const idle = async () =>
    (await handle.harness.snapshot(LiveDoc, handle.conversation.id, context))
      ?.run === undefined &&
    !(await handle.harness.snapshot(InboxDoc, handle.conversation.id, context))
      ?.items.length;
  if (!(await idle())) return;
  if (handle.reporter !== null) {
    if (!reported) await handle.reporter.kick();
    if (!handle.reporter.caughtUp) return;
  }
  if (!(await idle())) return;
  // Invariant: Commits and report passes call this concurrently: only the
  // first past the last await rotates.
  if (
    host.rotating.has(cid) ||
    host.opened.get(cid) !== opened ||
    host.clears.get(cid) !== clear ||
    clear.rotated ||
    host.closing ||
    host.deleting(cid)
  )
    return;
  host.rotating.add(cid);
  host.deps.log("durable_clear", { cid, held: clear.held.length });
  // Invariant: Rotation retires the storage that holds the forks.
  host.deps.clearingSides?.(cid);
  const rotation = (async () => {
    try {
      // A run's agent_settled hooks read their cwd from this session.
      await host.hooks.prepared(cid);
      await closeHarness(host, cid, opened);
      await retireCleared(host, cid, clear);
      host.deps.cwdChanged?.(cid, null);
      return await reopen();
    } finally {
      host.rotating.delete(cid);
      host.idle.retain(cid);
      host.viewChanged(cid);
    }
  })();
  host.opened.set(cid, rotation);
  host.watchFailure(cid, rotation);
  rotation.catch((error) => {
    if (host.opened.get(cid) === rotation) host.opened.delete(cid);
    host.deps.log("durable_clear_failed", { cid, error: String(error) });
  });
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
  const done = (host.clearWrites.get(cid) ?? Promise.resolve()).then(write);
  const tail = done.catch(() => undefined);
  host.clearWrites.set(cid, tail);
  void tail.then(() => {
    if (host.clearWrites.get(cid) === tail) host.clearWrites.delete(cid);
  });
  return done;
}

/** The conversation's clear state, read from clear.json on first open. */
export async function resumeClear(
  host: DurableHost,
  cid: string,
): Promise<ClearState | undefined> {
  let clear = host.clears.get(cid);
  if (clear === undefined) {
    const text = await slowSpan("clear_read_call", cid, () =>
      readFile(clearPath(host, cid), "utf8"),
    ).catch(() => undefined);
    clear =
      text === undefined
        ? undefined
        : slowSpan("clear_parse", cid, () => JSON.parse(text) as ClearState);
    if (clear !== undefined) host.clears.set(cid, clear);
  }
  // Invariant: A clear stopped while archiving (its archive directory exists)
  // is finished before anything opens the partly moved old store.
  const kept = join(host.archive.root, `${cid}.clear-${clear?.archive}`);
  if (
    clear &&
    !clear.rotated &&
    (await slowSpan("clear_archive_stat_call", cid, () => isDirectory(kept)))
  )
    await retireCleared(host, cid, clear);
  return clear;
}

/** Archive, then retire, the closed storage of a clear. */
async function retireCleared(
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
  clear.rotated = true;
  await writeClear(host, cid, clear);
}

/** Submit a rotated clear's held input to the fresh storage, then end it. */
export async function submitHeld(
  host: DurableHost,
  cid: string,
  clear: ClearState,
  opened: Opened,
): Promise<void> {
  const { conversation } = opened;
  // Invariant: A cleared conversation's fresh storage receives the input held
  // while the clear waited. A send during this loop joins it; one after the
  // clear ends submits directly. A cancel no longer edits the held list once
  // the old storage is retired (cancel in send.ts).
  while (clear.held.length) {
    const item = clear.held[0]!;
    const existing =
      !item.note &&
      host.deps.deliverDocEdits &&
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
    clear.held.splice(clear.held.indexOf(item), 1);
  }
  host.clears.delete(cid);
  await writeClear(host, cid, null);
}
