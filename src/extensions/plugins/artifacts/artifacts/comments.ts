// Comments live beside the Artifact's Git metadata (saving publishes no version; deleting the Artifact
// removes them). A reply joins its first comment's thread; resolving or deleting that comment covers the
// thread. Drafts show only to their author until sendComments sends them; pinned share links see one
// version's comments. A full Artifact drops its oldest disposable comments. Stale-rev updates are refused.
import { Buffer } from "node:buffer";
import { join } from "node:path";
import { withFileLock } from "recurse/files";
import { matchMarkdownQuote } from "recurse/markdown";
import { randomBytes } from "node:crypto";
import {
  ARTIFACT_WIRE_MAX_BYTES as WIRE_MAX_BYTES,
  MAX_COMMENT_TEXT,
  type ArtifactComment,
  type ArtifactCommentAnchor,
  type ArtifactCommentStatus,
} from "../protocol";
import {
  ArtifactConflict,
  ArtifactCorrupt,
  ArtifactInvalid,
  ArtifactLimit,
  ArtifactNotFound,
  blob,
  changed,
  context,
  detectEntry,
  mediaForName,
  tree,
  openRepository,
  published,
  readSideFile,
  resolveVersion,
  writeSideFile,
  type ArtifactContext,
  type SideFile,
} from "./store";

const MAX_BYTES = 1024 * 1024;
const MAX_COMMENTS = 500;
export const MAX_QUOTE = 2_000;
const MAX_PAGE = 512;
const FILE: SideFile = {
  name: "recurse-comments.json",
  max: MAX_BYTES,
  tooLarge: "Artifact comments are larger than 1 MiB",
  label: "Artifact comments",
};

/** Pin one published tree. The page locates the unique quote in its own rendered text. */
export async function commentAnchor(
  value: ArtifactContext,
  owner: string,
  id: string,
  text: string,
  signal?: AbortSignal,
) {
  const quote = text.replace(/\s+/g, " ").trim();
  if (!quote)
    throw new ArtifactInvalid("Quote some text from the published Doc.");
  const ctx = context(value);
  const repo = await openRepository(ctx, owner, id);
  const version = (await published(ctx, repo))!;
  const rows = await tree(ctx, repo, version);
  const entry = detectEntry(rows);
  if (!entry || mediaForName(entry) !== "text/markdown")
    throw new ArtifactInvalid(
      "Start threads by quote only on Docs, not Apps or Slides.",
    );
  let found: string | undefined;
  let candidates = 0;
  for (const [page, sha] of rows) {
    signal?.throwIfAborted();
    if (mediaForName(page) !== "text/markdown") continue;
    const bytes = await blob(ctx, repo, sha, WIRE_MAX_BYTES);
    const match = await matchMarkdownQuote(bytes, quote);
    candidates += match.candidates;
    if (match.found) found = page;
    if (found && candidates > 1)
      throw new ArtifactInvalid(
        "That text appears more than once. Give a longer quote.",
      );
  }
  if (!found)
    throw new ArtifactInvalid(
      "Text not found. Quote the published Doc as it reads on the page, without Markdown formatting.",
    );
  return { version, quote, page: found === entry ? undefined : found };
}

export interface Commenter {
  id: string;
  kind: ArtifactComment["author"]["kind"];
  name: string;
  typed?: true;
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
const commentId = (value: unknown) =>
  typeof value === "string" && /^[0-9a-f]{16}$/.test(value);
const fraction = (value: unknown) =>
  typeof value === "number" && value >= 0 && value <= 1;
const position = (value: unknown) =>
  value === undefined ||
  (Number.isSafeInteger(value) && (value as number) >= 1);
const optionalText = (value: unknown, max: number) =>
  value === undefined || (typeof value === "string" && value.length <= max);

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
      !position(box.image) ||
      !optionalText(box.src, 2048) ||
      !optionalText(box.alt, 1000)
    )
      return null;
    anchor.box = {
      x: box.x as number,
      y: box.y as number,
      w: box.w as number,
      h: box.h as number,
      ...(box.page === undefined ? {} : { page: box.page as number }),
      ...(box.image === undefined ? {} : { image: box.image as number }),
      ...(box.src === undefined ? {} : { src: box.src as string }),
      ...(box.alt === undefined ? {} : { alt: box.alt as string }),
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
    !commentId(value.id) ||
    (value.reply_to !== undefined && !commentId(value.reply_to)) ||
    (value.sent_in !== undefined && !commentId(value.sent_in)) ||
    !isObject(author) ||
    typeof author.id !== "string" ||
    !["operator", "guest", "agent"].includes(author.kind as string) ||
    typeof author.name !== "string" ||
    !STATUSES.includes(value.status) ||
    !boundedText(value.text, MAX_COMMENT_TEXT, false) ||
    ![value.rev, value.created, value.updated].every(Number.isSafeInteger)
  )
    throw new ArtifactCorrupt("Artifact comments are unreadable");
  return {
    ...anchor,
    id: value.id as string,
    ...(value.reply_to === undefined
      ? {}
      : { reply_to: value.reply_to as string }),
    ...(value.sent_in === undefined
      ? {}
      : { sent_in: value.sent_in as string }),
    author: {
      id: author.id,
      kind: author.kind as Commenter["kind"],
      name: author.name,
      ...(author.typed === true ? { typed: true } : {}),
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
  { author: { id: authorId, ...author }, sent_in, ...comment }: Stored,
  reader: string | null,
): ArtifactComment => ({
  ...comment,
  ...(sent_in && authorId === reader ? { sent_in } : {}),
  author,
  mine: authorId === reader,
});

export async function listComments(
  ctx: ArtifactContext,
  owner: string,
  id: string,
  reader: CommentReader,
): Promise<ArtifactComment[]> {
  const stored = await load(ctx, owner, id);
  const onVersion = (comment: Stored | undefined) =>
    reader.version === undefined || comment?.version === reader.version;
  const roots = new Map(stored.map((item) => [item.id, item]));
  return stored
    .filter(
      (comment) =>
        (comment.status !== "draft" || comment.author.id === reader.id) &&
        onVersion(comment) &&
        (!comment.reply_to || onVersion(roots.get(comment.reply_to))),
    )
    .map((comment) => view(comment, reader.id));
}

interface Outcome<T> {
  value: T;
  /** Comments whose threads must survive this change. */
  targets?: Stored[];
  unchanged?: boolean;
}

const rootOf = (comment: Stored) => comment.reply_to ?? comment.id;
const unsent = (comment: Stored) => comment.status === "draft";

/** Threads a full Artifact may drop whole, oldest first: resolved threads, then guests' drafts; open threads stay. A guest drops only guests' resolved threads. */
function evictable(
  comments: Stored[],
  targets: Stored[],
  guest: boolean,
): Stored[][] {
  const kept = new Set(targets.map(rootOf));
  const threads = new Map<string, Stored[]>();
  for (const item of comments) {
    const root = rootOf(item);
    if (!kept.has(root))
      threads.set(root, [...(threads.get(root) ?? []), item]);
  }
  const pick = (test: (root: Stored) => boolean) =>
    [...threads.entries()].flatMap(([id, items]) => {
      const root = items.find((item) => item.id === id);
      return root &&
        test(root) &&
        (root.status === "draft" || !items.some(unsent))
        ? [items]
        : [];
    });
  const resolved = (root: Stored) => root.status === "resolved";
  if (guest)
    return pick((root) => resolved(root) && root.author.kind === "guest");
  return [
    ...pick(resolved),
    ...pick((root) => root.status === "draft" && root.author.kind === "guest"),
  ];
}

/**
 * Drop evictable threads until `comments` fits, measuring each comment once. Guests' comments
 * may fill at most half, so guests cannot lock out the owner or agents.
 */
function fit(comments: Stored[], targets: Stored[], guest: boolean) {
  const sizes = new Map(
    comments.map((item) => [item, Buffer.byteLength(JSON.stringify(item)) + 1]),
  );
  const total = { count: 0, bytes: encode([]).byteLength - 1 };
  const guests = { count: 0, bytes: 0 };
  const count = (item: Stored, by: 1 | -1) => {
    for (const sum of item.author.kind === "guest"
      ? [total, guests]
      : [total]) {
      sum.count += by;
      sum.bytes += by * sizes.get(item)!;
    }
  };
  for (const item of comments) count(item, 1);
  const over = () =>
    total.count > MAX_COMMENTS ||
    total.bytes > MAX_BYTES ||
    (guest &&
      (guests.count > MAX_COMMENTS / 2 || guests.bytes > MAX_BYTES / 2));
  const dropped = new Set<Stored>();
  const candidates = evictable(comments, targets, guest);
  while (over()) {
    const next = candidates.shift();
    if (!next)
      throw new ArtifactLimit(
        guest
          ? "Guests' comments on this Artifact are full; resolve some first"
          : `An Artifact keeps up to ${MAX_COMMENTS} comments and 1 MiB of them; delete some first`,
      );
    for (const item of next) {
      dropped.add(item);
      count(item, -1);
    }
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
  const key = join(context(ctx).artifactsDir, owner, id, ".git", FILE.name);
  return withFileLock(key, async () => {
    const comments = await load(ctx, owner, id);
    const { value, targets = [], unchanged } = work(comments);
    if (unchanged) return value;
    const bytes = fit(comments, targets, actor.kind === "guest");
    await writeSideFile(ctx, owner, id, FILE, bytes);
    await changed(context(ctx), owner);
    return value;
  });
}

const encode = (comments: Stored[]) =>
  new TextEncoder().encode(JSON.stringify({ comments }));

/**
 * Open a comment by `author` on a version of this Artifact, or with `reply_to`, a reply in that
 * comment's thread. A caller-chosen `id` makes a repeated request return the author's existing comment unchanged.
 */
export async function addComment(
  ctx: ArtifactContext,
  owner: string,
  id: string,
  author: Commenter,
  input: unknown,
  signal?: AbortSignal,
): Promise<ArtifactComment> {
  const fields = isObject(input) ? input : {};
  const { text, id: chosen, reply_to: parent, version: read, status } = fields;
  const anchor = parent === undefined ? anchorOf(fields) : null;
  // A reply keeps the version it was written on (the published one by default), so a pinned link shows only its own.
  const replyVersion =
    parent !== undefined && read !== undefined
      ? anchorOf({ version: read, quote: "" })?.version
      : undefined;
  if (
    (parent === undefined
      ? !anchor
      : !commentId(parent) || (read !== undefined && !replyVersion)) ||
    !boundedText(text, MAX_COMMENT_TEXT, false) ||
    (chosen !== undefined && !commentId(chosen)) ||
    (status !== undefined && status !== "draft")
  )
    throw new ArtifactInvalid(
      `A comment needs a version and a quote of up to ${MAX_QUOTE} characters, or the id of the comment it replies to; 1 to ${MAX_COMMENT_TEXT} characters of text; and, optionally, an id of 16 hex digits and the status "draft"`,
    );
  const resolved = context(ctx);
  const repo = await openRepository(resolved, owner, id);
  const version = anchor?.version ?? replyVersion;
  if (version) await resolveVersion(resolved, repo, version);
  const written =
    replyVersion ??
    (parent === undefined
      ? undefined
      : ((await published(resolved, repo, false)) ?? undefined));
  return mutate(ctx, owner, id, author, (comments) => {
    signal?.throwIfAborted();
    const existing = comments.find((item) => item.id === chosen);
    if (existing && existing.author.id !== author.id)
      throw new ArtifactConflict("Another comment has this id");
    if (existing) return { value: view(existing, author.id), unchanged: true };
    let thread: ArtifactCommentAnchor | null = anchor;
    if (parent !== undefined) {
      const root = comments.find((item) => item.id === parent);
      if (!root || root.status === "draft")
        throw new ArtifactNotFound("comment not found");
      if (root.reply_to)
        throw new ArtifactInvalid("Reply to the thread's first comment");
      thread = anchorOf({ ...root, version: written ?? root.version });
    }
    const now = resolved.now().getTime();
    const comment: Stored = {
      ...thread!,
      id: (chosen as string | undefined) ?? randomBytes(8).toString("hex"),
      ...(parent === undefined ? {} : { reply_to: parent as string }),
      author: {
        id: author.id,
        kind: author.kind,
        name: author.name,
        ...(author.typed ? { typed: true } : {}),
      },
      status: status === "draft" ? "draft" : "sent",
      text: text as string,
      rev: 1,
      created: now,
      updated: now,
    };
    comments.push(comment);
    return { value: view(comment, author.id), targets: [comment] };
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
  draft: {},
  sent: { resolved: "moderator" },
  resolved: { sent: "moderator" },
};

/**
 * Change a comment's text (its author, while it is a draft) or a thread's status: a moderator
 * resolves and reopens threads by their first comment. Drafts are sent by sendComments.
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
    (change.text !== undefined &&
      !boundedText(change.text, MAX_COMMENT_TEXT, false)) ||
    (change.status !== undefined && !STATUSES.includes(change.status))
  )
    throw new ArtifactInvalid(
      `A comment has 1 to ${MAX_COMMENT_TEXT} characters and is a draft, sent or resolved`,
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
      if (comment.reply_to)
        throw new CommentForbidden(
          "Resolve or reopen the thread's first comment",
        );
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
    return { value: view(comment, actor.id), targets: [comment] };
  });
}

/**
 * Send the author's drafts named by id and the rev last read, all or none, as the submission `batch`.
 * Repeating a batch changes nothing, so a request whose answer was lost can be sent again.
 */
export async function sendComments(
  ctx: ArtifactContext,
  owner: string,
  id: string,
  actor: Commenter,
  input: unknown,
): Promise<ArtifactComment[]> {
  const { batch, comments: items } = isObject(input) ? input : {};
  if (
    !commentId(batch) ||
    !Array.isArray(items) ||
    !items.length ||
    items.length > MAX_COMMENTS ||
    !items.every(
      (item) =>
        isObject(item) && commentId(item.id) && Number.isSafeInteger(item.rev),
    ) ||
    new Set(items.map((item) => item.id)).size !== items.length
  )
    throw new ArtifactInvalid(
      `Name a batch id and 1 to ${MAX_COMMENTS} different comments, each with its id and rev`,
    );
  const wanted = items as { id: string; rev: number }[];
  return mutate(ctx, owner, id, actor, (comments) => {
    const now = context(ctx).now().getTime();
    const found = wanted.map(({ id: commentId, rev }) => {
      const comment = comments.find((item) => item.id === commentId);
      if (!comment || comment.author.id !== actor.id)
        throw new ArtifactNotFound("comment not found");
      const sent = comment.sent_in === batch;
      if (!sent && (comment.status !== "draft" || comment.rev !== rev))
        throw new ArtifactConflict("This comment changed elsewhere; reload it");
      return { comment, sent };
    });
    const changed = found.filter((item) => !item.sent);
    for (const { comment } of changed)
      Object.assign(comment, {
        status: "sent",
        sent_in: batch,
        rev: comment.rev + 1,
        updated: now,
      });
    return {
      value: found.map(({ comment }) => view(comment, actor.id)),
      targets: found.map(({ comment }) => comment),
      unchanged: !changed.length,
    };
  });
}

/** Delete a draft (its author) or any visible comment, with a first comment's replies (a moderator). */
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
    for (let at = comments.length - 1; at >= 0; at--)
      if (
        comments[at] === comment ||
        (!comment.reply_to && comments[at]!.reply_to === comment.id)
      )
        comments.splice(at, 1);
    return { value: undefined };
  });
}
