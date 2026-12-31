// Reading owns the view. Editing attaches a save session without replacing it.
import { DOMSerializer } from "prosemirror-model";
import {
  type DocumentMarkdownOptions,
  renderVerbatimBlock,
} from "../document-markdown.js";
import { mountEditor as mountMarkdown } from "./view.js";
import { parseMarkdown, schema } from "./markdown.js";

interface EditSession {
  text: string;
  type(value: string): void;
  flush(): void;
  status(message: string): void;
  images: {
    preview(name: string): string | undefined;
    upload(file: File): Promise<string>;
  };
}

export function mountDoc(
  root: HTMLElement,
  options: DocumentMarkdownOptions,
  text: string,
) {
  let editing: EditSession | undefined;
  const view = mountMarkdown(
    root,
    {
      ...options,
      reading: true,
      previous: undefined,
      resolveRelative(name, image, fragment) {
        return (
          (image ? editing?.images.preview(name) : undefined) ??
          options.resolveRelative?.(name, image, fragment) ??
          null
        );
      },
      uploadImage: (file) => editing!.images.upload(file),
      imageStatus: (message) => editing?.status(message),
    },
    text,
    (value) => editing?.type(value),
    () => editing?.flush(),
  );
  if (
    typeof options.previous === "string" &&
    !view.dom.querySelector(".markdown-plain")
  ) {
    const referenced = new Map<string, import("marked").Token>();
    const older = parseMarkdown(options.previous, true, referenced);
    const serializer = DOMSerializer.fromSchema(schema);
    const previous = new DOMSerializer(
      {
        ...serializer.nodes,
        as_written(node) {
          const block = document.createElement("div");
          renderVerbatimBlock(block, node.attrs.text, {
            ...options,
            previous: undefined,
            referenced,
            signal: AbortSignal.abort(),
            onImageFrame: undefined,
          });
          return block;
        },
      },
      serializer.marks,
    ).serializeFragment(older.content);
    if (!view.compare(previous)) {
      const notice = document.createElement("small");
      notice.className = "markdown-notice doc-diff-notice";
      view.dom.before(notice);
    }
  }
  return {
    view,
    attach(session: EditSession | undefined) {
      editing = session;
      if (session) view.replace(session.text);
      view.setEditing(!!session);
    },
  };
}
