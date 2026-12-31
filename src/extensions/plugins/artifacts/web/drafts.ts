// Reading a draft does not load the save session or start an editor.
import { page as viewer } from "./services.js";
export type Files = Readonly<Record<string, string>>;
export interface Draft {
  base: string;
  files: Files;
  key?: string;
  sent?: Files;
  images?: string[];
}
export function validFiles(value: unknown): value is Files {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((v) => typeof v === "string")
  );
}
export function drafts(agent: string): Record<string, Draft> {
  const value = viewer.drafts(agent).read();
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
      if (!viewer.drafts(agent).save(all)) return false;
      return viewer.drafts(agent).flush() && !drafts(agent)[file];
    },
  };
}
