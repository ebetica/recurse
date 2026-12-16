// Retry keys are bound to the original snapshot.
import { apiPath, type ApiReply } from "../../src/shared/api/index.js";
import { backendFor } from "../backends/index.js";
import { editBody } from "./model.js";
import { conversationUiState as store } from "../conversation-ui-state/index.js";
import { askToConfirm } from "../confirm-dialog.js";
import { modelStep } from "../model-step/index.js";

type Files = Readonly<Record<string, string>>;
interface Draft {
  base: string;
  files: Files;
  key?: string;
  sent?: Files;
  images?: string[];
}
type Result =
  | ApiReply<"PUT /api/artifacts/{artifact_id}/edit">
  | { detail: string };
interface Target {
  agent: string;
  id: string;
  path?: string;
  version: string;
  files: Files;
  status: (message: string) => void;
  published: (version: string) => void;
  discarded?: () => void;
}
interface Display {
  replace: (files: Files) => void;
  conflict: (
    result: Extract<Result, { conflict: true }>,
    resolve: (files: Files) => void,
  ) => void;
}
function validFiles(value: unknown): value is Files {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((v) => typeof v === "string")
  );
}
function same(a: Files, b: Files) {
  return (
    a === b ||
    (Object.keys(a).length === Object.keys(b).length &&
      Object.keys(a).every((path) => a[path] === b[path]))
  );
}
const storageKey = "artifact.drafts";
const pending = new Map<string, Promise<void>>();
function drafts(agent: string): Record<string, Draft> {
  const value = store.paneState(agent, storageKey, 1, "local");
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, Draft>)
    : {};
}
export function recoverDraft(agent: string, id: string, path: string) {
  const file = JSON.stringify([id, path]);
  const stored = drafts(agent)[file];
  if (
    !stored ||
    !validFiles(stored.files) ||
    typeof stored.files[path] !== "string"
  )
    return;
  return {
    text: stored.files[path],
    discard() {
      const all = drafts(agent);
      if (JSON.stringify(all[file]) !== JSON.stringify(stored)) return false;
      delete all[file];
      if (!store.setPaneState(agent, storageKey, 1, "local", all)) return false;
      store.flush(agent);
      return !store.dirtyLocal.has(agent) && !drafts(agent)[file];
    },
  };
}
function saveKey() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  return [...bytes]
    .map(
      (v, i) =>
        ([4, 6, 8, 10].includes(i) ? "-" : "") +
        v.toString(16).padStart(2, "0"),
    )
    .join("");
}

export async function openSession(
  target: Target,
  display: Display,
  signal: AbortSignal,
) {
  const { agent, id, path } = target;
  const file = JSON.stringify([id, path]);
  const instance = agent + file;
  while (pending.has(instance)) await pending.get(instance);
  const restored = drafts(agent)[file];
  let previous = JSON.stringify(restored);
  const draft: Draft =
    restored &&
    validFiles(restored.files) &&
    /^[a-f0-9]{40}$/.test(restored.base) &&
    (restored.sent === undefined || validFiles(restored.sent)) &&
    (restored.images === undefined ||
      (Array.isArray(restored.images) &&
        restored.images.every((id) => typeof id === "string"))) &&
    (restored.key === undefined || typeof restored.key === "string")
      ? restored
      : { base: target.version, files: { ...target.files } };
  let dirty = draft === restored,
    kept = true,
    confirming = false,
    blocked = false,
    conflict = false,
    remote = false;
  let version = target.version;
  let idle: number | undefined, deadline: number | undefined;
  let saving: Promise<void> | undefined;
  function status(message: string) {
    if (!signal.aborted)
      target.status(
        !kept && dirty
          ? "Can’t keep a copy in this browser. Save before leaving."
          : message,
      );
  }
  function persist(flush = false) {
    const all = drafts(agent);
    if (JSON.stringify(all[file]) !== previous) {
      kept = false;
      return;
    }
    if (dirty)
      all[file] =
        draft.sent === draft.files ? { ...draft, sent: undefined } : draft;
    else delete all[file];
    kept = store.setPaneState(agent, storageKey, 1, "local", all);
    if (kept) previous = JSON.stringify(all[file]);
    if (flush) {
      store.flush(agent);
      kept &&=
        !store.dirtyLocal.has(agent) &&
        JSON.stringify(drafts(agent)[file]) === previous;
    }
  }
  function clear() {
    clearTimeout(idle);
    clearTimeout(deadline);
    deadline = undefined;
  }
  function retry() {
    if (!signal.aborted) idle = window.setTimeout(flush, 15000);
  }
  function type(files: Files) {
    if (conflict || same(draft.files, files)) return;
    modelStep("ArtifactEdit", "Type", id, { params: [1] });
    if (draft.key) draft.sent ??= draft.files;
    draft.files = { ...files };
    dirty = true;
    persist();
    if (blocked) return;
    if (!remote) status("Saving…");
    clearTimeout(idle);
    idle = window.setTimeout(flush, 1500);
    deadline ??= window.setTimeout(flush, 10000);
  }
  async function send() {
    const sent = draft.sent ?? draft.files;
    const key = draft.key ?? saveKey();
    const images = draft.images?.filter(
      (id) => path && sent[path]?.includes(`image-${id}`),
    );
    const body = editBody(agent, draft.base, sent, key, images);
    if (!body) {
      if (!signal.aborted)
        target.status(
          "Too large to save. Shorten this page or copy your edits before leaving.",
        );
      return;
    }
    if (!draft.key) {
      draft.key = key;
      modelStep("ArtifactEdit", "SendSave", id, {
        params: [1, draft.key, draft.base],
      });
    }
    draft.sent = sent;
    persist(true);
    if (!remote) status("Saving…");
    try {
      const { response, data } = await backendFor(agent).apiJson<Result>(
        apiPath("PUT /api/artifacts/{artifact_id}/edit", {
          params: { artifact_id: id },
        }),
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body,
        },
      );
      if (!dirty) {
        if (response.ok && "version" in data) target.published(data.version);
        return;
      }
      if (response.ok && "version" in data && validFiles(data.files)) {
        modelStep("ArtifactEdit", "ApplyResult", id, { params: [1] });
        version = data.version;
        delete draft.key;
        delete draft.sent;
        if (images?.length)
          draft.images = draft.images?.filter((id) => !images.includes(id));
        blocked = remote = false;
        dirty = !same(draft.files, sent);
        draft.base = dirty ? data.draft : data.version;
        if (!dirty && !same(draft.files, data.files)) {
          draft.files = data.files;
          if (!signal.aborted) display.replace(draft.files);
        }
        persist(true);
        status(dirty ? "Saving…" : "Saved");
        target.published(data.version);
        if (dirty && deadline === undefined) flush();
      } else if (
        response.status === 409 &&
        "conflict" in data &&
        data.conflict
      ) {
        modelStep("ArtifactEdit", "ShowConflict", id, { params: [1] });
        conflict = true;
        clear();
        status("Choose which changes to keep");
        if (signal.aborted) return;
        for (const [name, part] of Object.entries(data.files))
          part.ours = draft.files[name] ?? part.ours;
        display.conflict(data, (files) => {
          if (signal.aborted || !conflict) return;
          modelStep("ArtifactEdit", "ResolveConflict", id, { params: [1] });
          conflict = blocked = remote = false;
          draft.base = data.head;
          draft.files = { ...files };
          delete draft.key;
          delete draft.sent;
          display.replace(draft.files);
          persist(true);
          flush();
        });
      } else if (response.status === 409 && "blocked" in data && data.blocked) {
        blocked = true;
        status(
          "The agent is editing this file — your changes are kept and will save when it finishes",
        );
        retry();
      } else {
        if (
          response.status >= 400 &&
          response.status < 500 &&
          response.status !== 409
        ) {
          delete draft.key;
          delete draft.sent;
          persist(true);
        } else retry();
        status(
          ("detail" in data && data.detail) ||
            "Couldn’t save. Press Ctrl or Cmd+S to retry.",
        );
      }
    } catch {
      if (!dirty) return;
      persist(true);
      status("Offline — your changes are kept in this browser");
      retry();
    }
  }
  function flush() {
    if (!dirty || conflict || confirming) return;
    clear();
    if (saving) {
      void saving.then(() => {
        if (dirty && !draft.key) flush();
      });
      return;
    }
    saving = send().finally(() => {
      saving = undefined;
      pending.delete(instance);
    });
    pending.set(instance, saving);
  }
  function flushNewEdits() {
    if (kept && !draft.key) flush();
  }
  function applyRemote(next: string, files: Files) {
    if (next === version) return;
    version = next;
    if (dirty) {
      if (blocked) flush();
      else if (!conflict) {
        remote = true;
        status(
          "A newer version is available — changes appear after your next save",
        );
      }
      return;
    }
    modelStep("ArtifactEdit", "ApplyRemote", id, {
      params: [1, next, draft.base],
    });
    draft.base = next;
    draft.files = { ...files };
    display.replace(draft.files);
  }
  function guard(retry: () => void) {
    if (confirming) return false;
    if (!dirty) return true;
    persist(true);
    if (kept) {
      flush();
      return true;
    }
    confirming = true;
    clear();
    void askToConfirm({
      title: draft.key
        ? "Discard unsent edits? A save already sent may still publish."
        : "Discard your unsaved changes to this Artifact?",
      keep: "Keep editing",
      confirm: "Discard",
    }).then((ok) => {
      confirming = false;
      if (signal.aborted) return;
      if (ok) {
        modelStep("ArtifactEdit", "Discard", id, { params: [1] });
        dirty = false;
        clear();
        persist(true);
        retry();
        if (!signal.aborted) target.discarded?.();
      } else if (dirty) flush();
    });
    return false;
  }
  if (!signal.aborted) {
    if (dirty) {
      modelStep("ArtifactEdit", "Reload", id, { params: [1] });
      flush();
    } else status("Saved");
    window.addEventListener("online", flush, { signal });
    window.addEventListener("pagehide", flushNewEdits, { signal });
    window.addEventListener(
      "beforeunload",
      (event) => {
        if (dirty) {
          persist(true);
          if (!kept) event.preventDefault();
        }
      },
      { signal },
    );
    signal.addEventListener(
      "abort",
      () => {
        clear();
        flush();
      },
      { once: true },
    );
  }
  return {
    type,
    stageImage(id: string) {
      (draft.images ??= []).push(id);
    },
    hasImage(id: string) {
      return draft.images?.includes(id);
    },
    blur: flushNewEdits,
    flush,
    async finish() {
      flush();
      while (saving) await saving;
      return dirty || signal.aborted
        ? undefined
        : { version, files: draft.files };
    },
    applyRemote,
    guard,
    get dirty() {
      return dirty;
    },
    get files() {
      return draft.files;
    },
  };
}
