// A durable queue identifies both the document and its store across reloads.
import { originalStore } from "../panes/index.js";
import type { CommentBox, CommentDoc } from "./comment-state.js";

interface ThreadAnchor {
  /** Empty for a document without versions. */
  version: string;
  page?: string;
  quote: string;
  text_range?: { start: number; end: number };
  box?: CommentBox;
}
export interface ThreadComment extends ThreadAnchor {
  id: string;
  reply_to?: string;
  sent_in?: string;
  author: { kind: "operator" | "agent" | "guest"; name: string; typed?: true };
  mine: boolean;
  status: "draft" | "sent" | "resolved";
  text: string;
  rev: number;
  created: number;
  updated: number;
}

type Reply<T> = Promise<T | number>;
export interface ThreadStore {
  /** Unique lower-case store name. Document ids passed to all methods are local to this store. */
  name: string;
  /** First line of the message, including where the agent can find the document. */
  heading(agent: string, document: CommentDoc): string;
  noun?: string;
  maxLength?: number;
  signal: AbortSignal;
  /** Agent holding this document's shared queue, regardless of which agent shows it. */
  holder(agent: string, id: string): string;
  /** Agent to send comments to, or null if they cannot be sent. */
  recipient(agent: string, id: string): string | null;
  recipientDeleted(agent: string, id: string): Promise<boolean>;
  redirected(agent: string, id: string): void;
  /** Reply with the result, an HTTP refusal status, or 0 for no answer. DELETE succeeds with 204. */
  list(
    agent: string,
    id: string,
  ): Reply<{ comments: ThreadComment[]; drafts: boolean }>;
  /** Creating a draft twice with the same id must return the same comment. */
  create(
    agent: string,
    id: string,
    body: (ThreadAnchor | { reply_to: string; version?: string }) & {
      text: string;
      id: string;
      status?: "draft";
    },
  ): Reply<ThreadComment>;
  change(
    agent: string,
    id: string,
    comment: string,
    change: { rev: number; text?: string; status?: ThreadComment["status"] },
  ): Reply<ThreadComment>;
  delete(
    agent: string,
    id: string,
    comment: string,
    rev: number,
  ): Promise<number>;
  /** Mark the drafts sent once per batch id. 400, 404, 409 and 413 return them to drafts; other errors retry. */
  send(
    agent: string,
    id: string,
    batch: string,
    comments: { id: string; rev: number }[],
  ): Reply<ThreadComment[]>;
}

const stores = new Map<string, ThreadStore & { stop: () => void }>();
// Retain the original storage keys; other stores get an independent namespace.
export const documentKey = (name: string, id: string) =>
  name === originalStore ? id : `@${name}:${id}`;
export const documentId = (key: string) => key.replace(/^@[a-z0-9-]+:/, "");
export const threadStore = (key: string) =>
  stores.get(/^@([a-z0-9-]+):/.exec(key)?.[1] ?? originalStore);
export const OFF = "The comment source is off; turn it on and retry.";

export function registerStore(store: ThreadStore) {
  const { name, signal } = store;
  if (!/^[a-z0-9-]+$/.test(name) || signal.aborted)
    throw new Error("Cannot register comment store " + name);
  const controller = new AbortController();
  const stop = () => controller.abort();
  const registration = { ...store, signal: controller.signal, stop };
  stores.get(name)?.stop();
  stores.set(name, registration);
  signal.addEventListener("abort", stop, { once: true });
  controller.signal.addEventListener(
    "abort",
    () => {
      signal.removeEventListener("abort", stop);
      stores.delete(name);
    },
    { once: true },
  );
  return registration;
}

/** Release the queue and its cross-tab lock even if a retired store never answers. */
export async function answerOf<T>(
  store: ThreadStore,
  request: Promise<T>,
): Promise<T> {
  const { signal } = store;
  let cancel!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    const answer = await Promise.race([request, stopped]);
    signal.throwIfAborted();
    return answer;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/** A new comment id; requests that name it can be repeated safely. */
export const newServerId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
