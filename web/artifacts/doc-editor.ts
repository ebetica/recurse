// A dirty editor must survive remote publications.
import type { mountDoc } from "./doc-view.js";
import type { mountEditor as mountMarkdown } from "../markdown-editor/index.js";
import { conflictBanner } from "./doc-conflicts.js";
import { docImages } from "./doc-images.js";
import { openSession } from "./save-session.js";

export async function startEditing(
  root: HTMLElement,
  editor: ReturnType<typeof mountMarkdown>,
  options: Parameters<typeof mountDoc>[1],
  target: Parameters<typeof openSession>[0] & { path: string },
) {
  const { signal } = options;
  const { path } = target;
  const session = await openSession(
    target,
    {
      replace(files) {
        editor.replace(files[path]!);
      },
      conflict(result, resolve) {
        const { base, ours, theirs } = result.files[path]!;
        const region = conflictBanner(
          base,
          ours,
          theirs,
          renderOptions,
          (text) => {
            if (signal.aborted) return;
            editor.conflict();
            resolve({ [path]: text });
          },
        );
        editor.conflict(region);
      },
    },
    signal,
  );
  if (signal.aborted) return;
  const images = docImages(target.agent, session, signal);
  const renderOptions: typeof options = {
    ...options,
    resolveRelative(name, image, fragment) {
      return (
        (image ? images.preview(name) : undefined) ??
        options.resolveRelative?.(name, image, fragment) ??
        null
      );
    },
  };
  root.addEventListener(
    "focusout",
    (event) => {
      if (!root.contains(event.relatedTarget as Node | null)) session.blur();
    },
    { signal },
  );
  return {
    images,
    status: target.status,
    text: session.files[path]!,
    type: (text: string) => session.type({ [path]: text }),
    toggle: editor.toggle,
    get source() {
      return editor.source;
    },
    guard: session.guard,
    flush: session.flush,
    async finish() {
      const saved = editor.uploadingImage ? undefined : await session.finish();
      if (editor.uploadingImage) {
        target.status("Wait for the image upload, then choose Done.");
        return;
      }
      return saved && { version: saved.version, text: saved.files[path]! };
    },
    get dirty() {
      return session.dirty;
    },
    applyRemote(version: string, text: string) {
      session.applyRemote(version, { [path]: text });
      for (const el of root.querySelectorAll(".doc-verbatim"))
        el.dispatchEvent(new Event("doc-refresh"));
    },
  };
}
