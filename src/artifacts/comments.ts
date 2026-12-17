// Comments live beside the Artifact's Git metadata: saving one publishes no version; deleting the
// Artifact removes them. Drafts are visible only to their author; a version-pinned share link sees only
// that version's comments. A full Artifact drops its oldest guest drafts, then (not for guests) its
// oldest resolved comments. An update names the rev it last read; a stale rev is refused.
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import type {
  ArtifactComment,
  ArtifactCommentAnchor,
  ArtifactCommentStatus,
} from "../shared/artifacts";
import {
  ArtifactConflict,
  ArtifactCorrupt,
  ArtifactInvalid,
  ArtifactLimit,
  ArtifactNotFound,
  changed,
  context,
  openRepository,
  readSideFile,
  resolveVersion,
  writeSideFile,
  type ArtifactContext,
  type SideFile,
} from "./store";

const MAX_BYTES = 1024 * 1024;
const MAX_COMMENTS = 500;
const MAX_TEXT = 10_000;
const MAX_QUOTE = 2_000;
const MAX_PAGE = 512;
const FILE: SideFile = {
  name: "recurse-comments.json",
  max: MAX_BYTES,
  tooLarge: "Artifact comments are larger than 1 MiB",
  label: "Artifact comments",
};

export interface Commenter {
  id: string;
  kind: ArtifactComment["author"]["kind"];
  name: string;
  moderator: boolean;
}

interface CommentReader {
  id: string | null;
  version?: string;
}

interface Stored extends Omit<ArtifactComment, "author" | "mine"> {
  author: ArtifactComment["author"] & { id: string };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const boundedText = (value: unknown, max: number, empty = true) =>
  typeof value === "string" &&
  value.length <= max &&
  (empty || value.length > 0);
const fraction = (value: unknown) =>
  typeof value === "number" && value >= 0 && value <= 1;
const position = (value: unknown) =>
  value === undefined ||
  (Number.isSafeInteger(value) && (value as number) >= 1);

/** The anchor fields of `value`, or null when any is malformed. */
function anchorOf(
  value: Record<string, unknown>,
): ArtifactCommentAnchor | null {
  const { version, page, quote, text_range: range, box } = value;
  if (
    typeof version !== "string" ||
    !/^[0-9a-f]{40}$/.test(version) ||
    (page !== undefined &&
      (!boundedText(page, MAX_PAGE, false) ||
        /[\p{Cc}\p{Cf}]/u.test(page as string))) ||
    !boundedText(quote, MAX_QUOTE)
  )
    return null;
  const anchor: ArtifactCommentAnchor = { version, quote: quote as string };
  if (page !== undefined) anchor.page = page as string;
  if (range !== undefined) {
    if (
      !isObject(range) ||
      !Number.isSafeInteger(range.start) ||
      !Number.isSafeInteger(range.end) ||
      (range.start as number) < 0 ||
      (range.end as number) < (range.start as number)
    )
      return null;
    anchor.text_range = {
      start: range.start as number,
      end: range.end as number,
    };
  }
  if (box !== undefined) {
    if (
      !isObject(box) ||
      ![box.x, box.y, box.w, box.h].every(fraction) ||
      !position(box.page) ||
      !position(box.image)
    )
      return null;
    anchor.box = {
      x: box.x as number,
      y: box.y as number,
      w: box.w as number,
      h: box.h as number,
      ...(box.page === undefined ? {} : { page: box.page as number }),
      ...(box.image === undefined ? {} : { image: box.image as number }),
    };
  }
  return anchor;
}

const STATUSES: readonly unknown[] = ["draft", "sent", "resolved"];

function storedComment(value: unknown): Stored {
  const author = isObject(value) ? value.author : null;
  const anchor = isObject(value) ? anchorOf(value) : null;
  if (
    !isObject(value) ||
    !anchor ||
    typeof value.id !== "string" ||
    !/^[0-9a-f]{16}$/.test(value.id) ||
    !isObject(author) ||
    typeof author.id !== "string" ||
    !["operator", "guest", "agent"].includes(author.kind as string) ||
    typeof author.name !== "string" ||
    !STATUSES.includes(value.status) ||
    !boundedText(value.text, MAX_TEXT, false) ||
    ![value.rev, value.created, value.updated].every(Number.isSafeInteger)
  )
    throw new ArtifactCorrupt("Artifact comments are unreadable");
  return {
    ...anchor,
    id: value.id,
    author: {
      id: author.id,
      kind: author.kind as Commenter["kind"],
      name: author.name,
    },
    status: value.status as ArtifactCommentStatus,
    text: value.text as string,
    rev: value.rev as number,
    created: value.created as number,
    updated: value.updated as number,
  };
}

async function load(
  ctx: ArtifactContext,
  owner: string,
  id: string,
): Promise<Stored[]> {
  const bytes = await readSideFile(ctx, owner, id, FILE);
  if (bytes === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    throw new ArtifactCorrupt("Artifact comments are unreadable");
  }
  if (!isObject(parsed) || !Array.isArray(parsed.comments))
    throw new ArtifactCorrupt("Artifact comments are unreadable");
  return parsed.comments.map(storedComment);
}

const view = (
  { author: { id: authorId, ...author }, ...comment }: Stored,
  reader: string | null,
): ArtifactComment => ({ ...comment, author, mine: authorId === reader });

export async function listComments(
  ctx: ArtifactContext,
  owner: string,
  id: string,
  reader: CommentReader,
): Promise<ArtifactComment[]> {
  return (await load(ctx, owner, id))
    .filter(
      (comment) =>
        (comment.status !== "draft" || comment.author.id === reader.id) &&
        (reader.version === undefined || comment.version === reader.version),
    )
    .map((comment) => view(comment, reader.id));
}

const locks = new Map<string, Promise<unknown>>();

interface Outcome<T> {
  value: T;
  target?: Stored;
  unchanged?: boolean;
}

/** Comments a full Artifact may drop, oldest first: guests' drafts, then, for others, resolved ones. */
const evictable = (
  comments: Stored[],
  target: Stored | undefined,
  guest: boolean,
) => [
  ...comments.filter(
    (item) =>
      item !== target &&
      item.status === "draft" &&
      item.author.kind === "guest",
  ),
  ...(guest
    ? []
    : comments.filter((item) => item !== target && item.status === "resolved")),
];

/** Drop evictable comments until `comments` fits, measuring each comment once. */
function fit(comments: Stored[], target: Stored | undefined, guest: boolean) {
  const sizes = new Map(
    comments.map((item) => [item, Buffer.byteLength(JSON.stringify(item)) + 1]),
  );
  let count = comments.length;
  let bytes = encode([]).byteLength - 1;
  for (const size of sizes.values()) bytes += size;
  const dropped = new Set<Stored>();
  const candidates = evictable(comments, target, guest);
  while (count > MAX_COMMENTS || bytes > MAX_BYTES) {
    const next = candidates[dropped.size];
    if (!next)
      throw new ArtifactLimit(
        `An Artifact keeps up to ${MAX_COMMENTS} comments and 1 MiB of them; delete some first`,
      );
    dropped.add(next);
    count -= 1;
    bytes -= sizes.get(next)!;
  }
  return encode(comments.filter((item) => !dropped.has(item)));
}

/** Serialize changes per Artifact; only this server writes its comment files. */
async function mutate<T>(
  ctx: ArtifactContext,
  owner: string,
  id: string,
  actor: Commenter,
  work: (comments: Stored[]) => Outcome<T>,
): Promise<T> {
  const key = `${owner}/${id}`;
  const previous = locks.get(key) ?? Promise.resolve();
  const run = previous.then(async () => {
    const comments = await load(ctx, owner, id);
    const { value, target, unchanged } = work(comments);
    if (unchanged) return value;
    const bytes = fit(comments, target, actor.kind === "guest");
    await writeSideFile(ctx, owner, id, FILE, bytes);
    await changed(context(ctx), owner);
    return value;
  });
  const settled = run.catch(() => {});
  locks.set(key, settled);
  void settled.then(() => {
    if (locks.get(key) === settled) locks.delete(key);
  });
  return run;
}

const encode = (comments: Stored[]) =>
  new TextEncoder().encode(JSON.stringify({ comments }));

/**
 * Save a draft comment (or, for an agent's reply, a sent one) by `author` on a version of this
 * Artifact. A caller-chosen `id` makes a repeated request return the author's existing comment unchanged.
 */
export async function addComment(
  ctx: ArtifactContext,
  owner: string,
  id: string,
  author: Commenter,
  input: unknown,
  status: "draft" | "sent" = "draft",
): Promise<ArtifactComment> {
  const anchor = isObject(input) ? anchorOf(input) : null;
  const text = isObject(input) ? input.text : undefined;
  const chosen = isObject(input) ? input.id : undefined;
  if (
    !anchor ||
    !boundedText(text, MAX_TEXT, false) ||
    (chosen !== undefined &&
      (typeof chosen !== "string" || !/^[0-9a-f]{16}$/.test(chosen)))
  )
    throw new ArtifactInvalid(
      `A comment needs a version, a quote of up to ${MAX_QUOTE} characters, 1 to ${MAX_TEXT} characters of text and, optionally, an id of 16 hex digits`,
    );
  const resolved = context(ctx);
  await resolveVersion(
    resolved,
    await openRepository(resolved, owner, id),
    anchor.version,
  );
  return mutate(ctx, owner, id, author, (comments) => {
    const existing = comments.find((item) => item.id === chosen);
    if (existing && existing.author.id !== author.id)
      throw new ArtifactConflict("Another comment has this id");
    if (existing) return { value: view(existing, author.id), unchanged: true };
    const now = resolved.now().getTime();
    const comment: Stored = {
      ...anchor,
      id: (chosen as string | undefined) ?? randomBytes(8).toString("hex"),
      author: { id: author.id, kind: author.kind, name: author.name },
      status,
      text: text as string,
      rev: 1,
      created: now,
      updated: now,
    };
    comments.push(comment);
    return { value: view(comment, author.id), target: comment };
  });
}

/** Refused because the caller may not make this change. */
export class CommentForbidden extends Error {}

function find(
  comments: Stored[],
  commentId: string,
  actor: Commenter,
  rev: unknown,
): Stored {
  const comment = comments.find((item) => item.id === commentId);
  if (
    !comment ||
    (comment.status === "draft" && comment.author.id !== actor.id)
  )
    throw new ArtifactNotFound("comment not found");
  if (rev !== comment.rev)
    throw new ArtifactConflict("This comment changed elsewhere; reload it");
  return comment;
}

const ALLOWED: Record<
  ArtifactCommentStatus,
  Partial<Record<ArtifactCommentStatus, "author" | "moderator">>
> = {
  draft: { sent: "author", resolved: "moderator" },
  sent: { resolved: "moderator" },
  resolved: { sent: "moderator" },
};

/**
 * Change a comment's text (its author, while it is a draft) or status: the author
 * sends a draft; a moderator can also resolve their own draft on submission or resolve and reopen sent comments.
 */
export async function updateComment(
  ctx: ArtifactContext,
  owner: string,
  id: string,
  commentId: string,
  actor: Commenter,
  change: { rev?: unknown; text?: unknown; status?: unknown },
): Promise<ArtifactComment> {
  if (
    (change.text !== undefined && !boundedText(change.text, MAX_TEXT, false)) ||
    (change.status !== undefined && !STATUSES.includes(change.status))
  )
    throw new ArtifactInvalid(
      `A comment has 1 to ${MAX_TEXT} characters and is a draft, sent or resolved`,
    );
  return mutate(ctx, owner, id, actor, (comments) => {
    const comment = find(comments, commentId, actor, change.rev);
    const isAuthor = comment.author.id === actor.id;
    if (!isAuthor && !actor.moderator)
      throw new CommentForbidden("You can't change this comment");
    const text = change.text ?? comment.text;
    const status = (change.status ?? comment.status) as ArtifactCommentStatus;
    if (text === comment.text && status === comment.status)
      return { value: view(comment, actor.id), unchanged: true };
    if (text !== comment.text && (comment.status !== "draft" || !isAuthor))
      throw new CommentForbidden("Only a draft's author can change its text");
    if (status !== comment.status) {
      const who = ALLOWED[comment.status][status];
      if (!who || (who === "author" ? !isAuthor : !actor.moderator))
        throw new CommentForbidden(
          `You can't make this ${comment.status} comment ${status}`,
        );
    }
    Object.assign(comment, {
      text,
      status,
      rev: comment.rev + 1,
      updated: context(ctx).now().getTime(),
    });
    return { value: view(comment, actor.id), target: comment };
  });
}

/** Delete a draft (its author) or any visible comment (a moderator). */
export async function deleteComment(
  ctx: ArtifactContext,
  owner: string,
  id: string,
  commentId: string,
  actor: Commenter,
  rev: unknown,
): Promise<void> {
  await mutate(ctx, owner, id, actor, (comments) => {
    const comment = find(comments, commentId, actor, rev);
    if (!actor.moderator && comment.status !== "draft")
      throw new CommentForbidden("Only a draft's author can delete it");
    comments.splice(comments.indexOf(comment), 1);
    return { value: undefined };
  });
}
