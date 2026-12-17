// Comments kept with an Artifact on the server that owns it, as /api/artifacts/{id}/comments serves them.

export type ArtifactCommentStatus = "draft" | "sent" | "resolved";

interface ArtifactCommentBox {
  /** One-based PDF page. */
  page?: number;
  /** One-based image position within the Markdown revision. */
  image?: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ArtifactCommentAnchor {
  version: string;
  /** A Doc subpage's path; absent for the entry page. */
  page?: string;
  quote: string;
  /** The selection's offsets in the page's text. */
  text_range?: { start: number; end: number };
  box?: ArtifactCommentBox;
}

export interface ArtifactComment extends ArtifactCommentAnchor {
  id: string;
  author: { kind: "operator" | "guest" | "agent"; name: string };
  /** Whether the reader wrote it. */
  mine: boolean;
  status: ArtifactCommentStatus;
  text: string;
  /** Raised by every change; an update names the value it last read. */
  rev: number;
  created: number;
  updated: number;
}
