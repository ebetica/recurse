// An App's uncaught errors as text for its agent. An App controls the text, so
// each error is cut to one short line. `at` is its stack: line and
// column pairs in the built page.
import { artifactWorkingPath } from "./working_path.js";

export const MAX_PAGE_ERRORS = 20;
export const MAX_ERROR_REPORTS = 3;
const MAX_PAGE_ERROR_CHARS = 300;

export interface PageError {
  text: string;
  at: [number, number][];
}

export function pageErrorLine(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const line = value.trim().split("\n", 1)[0]!.trim();
  if (!line) return null;
  return line.length > MAX_PAGE_ERROR_CHARS
    ? `${line.slice(0, MAX_PAGE_ERROR_CHARS - 1)}…`
    : line;
}

export function pageErrorFrames(value: unknown): [number, number][] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, 20)
    .filter(
      (at): at is [number, number] =>
        Array.isArray(at) && at.length === 2 && at.every(Number.isSafeInteger),
    );
}

export function pageErrorReport(
  app: { id: string; title: string; owner_agent_id?: string | null },
  version: string,
  errors: readonly string[],
): string {
  return [
    `The App "${app.title}" (id: ${app.id}, version: ${version}) raised errors in the Artifacts pane:`,
    ...errors.map((error) => `- ${error}`),
    "",
    app.owner_agent_id
      ? `Edit the files at ${artifactWorkingPath(app.owner_agent_id, app.id)} and git commit to publish and rerun the App check. Read the hook's check output and screenshots.`
      : "Use artifact list to find the working path, edit its files and git commit to publish and rerun the App check.",
  ].join("\n");
}
