// The selection and comment bar shared by documents, files and image viewers.
import type { PreparedCrop } from "./comment-crops.js";
import type { TextOffsets } from "./selection-text/index.js";

export interface CommentBox {
  /** One-based PDF page. */
  page?: number;
  /** One-based image position within the Markdown revision. */
  image?: number;
  /** The image's authored source and alt text, for finding it in later versions. */
  src?: string;
  alt?: string;
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Comment {
  cid: string;
  agentId: string;
  artifactId: string;
  version: string;
  page?: string;
  title: string;
  quote: string;
  /** The full selection in the original document's text, before quote truncation. */
  textRange?: TextOffsets;
  text: string;
  box?: CommentBox;
  crop?: PreparedCrop;
}
export interface CommentDoc {
  id: string;
  owner_agent_id?: string;
  title: string;
  version: string | null;
  noun?: "file";
  markdownPreview?: boolean;
  /** A second view of this file whose comments must survive closing the pane. */
  alternateId?: string;
  path?: string;
  page?: string;
}
export interface CommentPane extends HTMLElement {
  _notes: {
    agentId: string | null;
    selId: string | null;
    deleting: boolean;
    sendFailed: boolean;
    contentInfo: CommentDoc | null;
    threads?: CommentThreads;
    selectedPage?: string | null;
    docImage?: {
      index: number;
      source: string;
      alt: string;
      occurrences: number[];
    };
    /** Images in gallery order, including the displayed image. */
    galleryDocs?: (CommentDoc & { open(): Promise<CommentPane | null> })[];
  };
}
export interface CommentRendering {
  renderBar(pane: CommentPane): void;
  renderComments(pane: CommentPane): void;
}
export function createCommentState(agentId: string): CommentPane["_notes"] {
  return {
    deleting: false,
    sendFailed: false,
    agentId,
    selId: null,
    contentInfo: null,
  };
}
export function usesThreads(pane: CommentPane): boolean {
  return !!pane._notes.threads;
}
export function displayedInfo(pane: CommentPane): CommentDoc | null {
  const info = pane._notes.contentInfo;
  return info?.id === pane._notes.selId ? info : null;
}

interface CommentThreads extends CommentRendering {
  name: string;
  post(
    pane: CommentPane,
    note: Comment,
    leaving: boolean,
  ): string | (() => void);
}
