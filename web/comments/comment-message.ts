// Chat text for Artifact and file comments: the document, then each passage or box with its note.
import { documentKey, threadStore } from "./thread-store.js";
import { codeSelections } from "./selection-text/index.js";
import { commentRoot, comparisonSources } from "./selection-comments.js";
import { findBoxFrame } from "./box/index.js";
import { newestCommittedOffset } from "../row-thread-state/index.js";
import { newClientMessageId } from "../composer/index.js";
import { commentBoxCoordinates, prepareCommentCrop } from "./comment-crops.js";
import { queueComments, type Submission } from "./comment-outbox.js";
import type { Comment, CommentDoc, CommentPane } from "./comment-state.js";

interface CommentLocation {
  start: number;
  end: number;
  line: number;
}

// Resolves live Range offsets and start line into concatenated document text.
// Detached/outside ranges stay quote-only; splitText remaps live endpoints.
function locateComment(root: Element, range: Range): CommentLocation | null {
  const owner = root.ownerDocument || document;
  const walker = owner.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  const offsets = new Map<Node, number>();
  const comparing = root.classList.contains("doc-comparison");
  let block: Element | null = null;
  let full = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement?.closest(".files-box-hint")) continue;
    if (comparing) {
      const next = node.parentElement!.closest(".ProseMirror > *");
      if (block && next !== block) full += "\n";
      block = next;
    }
    offsets.set(node, full.length);
    full += node.textContent || "";
  }
  const toOffset = (container: Node, offset: number): number | null => {
    const base = offsets.get(container);
    return base === undefined ||
      offset < 0 ||
      offset > (container.textContent || "").length
      ? null
      : base + offset;
  };
  const start = toOffset(range.startContainer, range.startOffset);
  const end = toOffset(range.endContainer, range.endOffset);
  if (start === null || end === null || end < start) return null;
  let line = 1;
  for (let i = 0; i < start; i++) if (full[i] === "\n") line++;
  return { start, end, line };
}
// Invariant: Wrapping text in marks collapses the stored Range onto the
// parent, so a marked comment is located by its marks' own text.
function markedRange(root: Element, cid: string): Range | null {
  const marks = root.querySelectorAll(`mark[data-cid="${CSS.escape(cid)}"]`);
  const first = marks[0]?.firstChild;
  const last = marks[marks.length - 1]?.lastChild;
  if (!first || !last) return null;
  const range = root.ownerDocument.createRange();
  range.setStart(first, 0);
  range.setEnd(last, last.textContent?.length ?? 0);
  return range;
}
interface MessageOptions {
  /** Shown passages by comment id, for line locations. */
  ranges?: Map<string, Range>;
  /** A lead-in for each comment by id, such as which comment it is. */
  labels?: Map<string, string>;
  /** Artifact drafts the server marks sent before the message goes out. */
  submit?: Submission;
}
function composeMessage(
  pane: CommentPane,
  displayed: CommentDoc,
  notes: Comment[],
  crops?: Map<string, { filename: string; url: string }>,
  { ranges, labels }: MessageOptions = {},
): string {
  const name = pane._notes.threads?.name;
  const heading =
    name &&
    threadStore(documentKey(name, displayed.id))?.heading(
      pane._notes.agentId!,
      displayed,
    );
  const lines = [
    displayed.markdownPreview
      ? `Comments on file "${displayed.title}" (path: ${displayed.path}, version: ${displayed.version}, Markdown preview):`
      : displayed.noun === "file"
        ? `Comments on file "${displayed.title}" (${displayed.path ? `path: ${displayed.path}` : `id: ${displayed.id}`}):`
        : (heading ?? `Comments on "${displayed.title}":`),
    "",
  ];
  let boxNumber = 0;
  for (const note of notes) {
    const { box } = note;
    const label = labels?.get(note.cid);
    if (box) {
      boxNumber++;
      const crop = crops?.get(note.cid);
      const source = box.page
        ? ` (page ${box.page})`
        : box.image
          ? ` (image ${box.image})`
          : "";
      lines.push(
        `- ${label ? `${label}, ` : ""}box ${boxNumber}${source}, ${commentBoxCoordinates(box, note.crop?.pixels)}${crop ? `, attached as ${crop.filename}` : crops ? " (crop unavailable; coordinates only)" : ""}:`,
        note.text.trim(),
        ...(crop ? [`![${crop.filename}](${crop.url})`] : []),
        "",
      );
      continue;
    }
    let prefix: string | null = null;
    try {
      const root = commentRoot(pane);
      const code = root && codeSelections.get(root);
      const range =
        root &&
        !code &&
        !note.textRange?.rendered &&
        !displayed.markdownPreview &&
        (ranges?.get(note.cid) ?? markedRange(root, note.cid));
      const markdown =
        root &&
        pane.querySelector(".doc-edit-button") &&
        comparisonSources.get(root);
      const line =
        code?.line ??
        (markdown
          ? (start: number) => markdown.slice(0, start).split(/\r\n?|\n/).length
          : null);
      const location =
        line &&
        note.textRange &&
        !note.textRange.rendered &&
        !displayed.markdownPreview
          ? { ...note.textRange, line: line(note.textRange.start) }
          : root && range
            ? locateComment(root, range)
            : null;
      if (location)
        prefix = `line ${location.line}, chars ${location.start}-${location.end}`;
    } catch {
      prefix = null;
    }
    prefix = [label, prefix].filter(Boolean).join(", ");
    if (prefix) prefix = `- ${prefix}:`;
    if (prefix) lines.push(prefix);
    lines.push(
      ...note.quote.split("\n").map((line) => `> ${line}`),
      note.text.trim(),
      "",
    );
  }
  return lines.join("\n").trim();
}

/** Queue one chat message to `recipient` with these documents' comments and their box crops. */
export function queueCommentMessage(
  pane: CommentPane,
  recipient: string,
  groups: { doc: CommentDoc; notes: Comment[] }[],
): boolean {
  return prepareCommentMessage(pane, recipient, groups).send();
}

/** Compose the message from what the pane shows now, to queue later or cancel. */
export function prepareCommentMessage(
  pane: CommentPane,
  recipient: string,
  groups: { doc: CommentDoc; notes: Comment[] }[],
  options?: MessageOptions,
): { send(): boolean; cancel(): void } {
  const prepared: Array<{
    token: string;
    filename: string;
    crop: ReturnType<typeof prepareCommentCrop>;
    own: boolean;
  }> = [];
  let boxNumber = 0;
  const snapshot = groups
    .map(({ doc, notes }) => {
      const stem =
        doc.title
          .replace(/\.[^.]+$/, "")
          .replace(/[^a-zA-Z0-9_-]/g, "-")
          .slice(0, 100) || "file";
      const placeholders = new Map<string, { filename: string; url: string }>();
      for (const note of notes) {
        if (!note.box) continue;
        const filename = stem + "-box-" + ++boxNumber + ".jpg";
        const own = !note.crop;
        const crop =
          note.crop ??
          (!note.box.image && doc.id === pane._notes.selId
            ? prepareCommentCrop(findBoxFrame(pane, note.box), note.box)
            : null);
        if (!crop) continue;
        const token = "recurse-comment-crop-" + newClientMessageId();
        placeholders.set(note.cid, { filename, url: token });
        prepared.push({ token, filename, crop, own });
      }
      return composeMessage(pane, doc, notes, placeholders, options);
    })
    .join("\n\n");
  const text = groups
    .map(({ doc, notes }) =>
      composeMessage(pane, doc, notes, undefined, options),
    )
    .join("\n\n");
  return {
    send: () =>
      queueComments(
        {
          ...(options?.submit ? { submit: options.submit } : {}),
          recipient,
          text,
          snapshot,
          count: groups.reduce((sum, item) => sum + item.notes.length, 0),
          clientId: newClientMessageId(),
          sinceOffset: newestCommittedOffset(recipient),
          crops: prepared.map(({ token, filename }) => ({ token, filename })),
        },
        prepared.map(({ crop }) => crop),
      ),
    cancel: () => {
      for (const { crop, own } of prepared) if (own) crop.release();
    },
  };
}
