// Message origins used by core when stamping, parsing and displaying messages.
export const MESSAGE_ORIGINS = [
  "operator",
  "agent",
  "scheduled",
  "platform",
  "service",
  "app",
  "plugin",
] as const;

/** Origins inside `[recurse-origin: …]`, as regex alternatives; `user` is `operator`. */
export const ORIGIN_STAMP = ["user", ...MESSAGE_ORIGINS].join("|");

/** Sender ids inside `[recurse-from: …]`: an agent, API key, share-link guest, App or plugin. */
export const SENDER_STAMP = String.raw`[A-Za-z0-9][A-Za-z0-9_-]{0,127}(?:@[A-Za-z0-9._-]{1,32})?|key\.[A-Za-z0-9._-]{1,32}|guest\.[a-f0-9]{16}|app\.[A-Za-z0-9][A-Za-z0-9_-]{0,159}|plugin\.[a-z][a-z0-9-]{0,39}`;

/** Input from outside Recurse, refused while the agent's safety review is off. */
export const needsSafetyReview = (origin: string): boolean =>
  origin === "service" || origin === "app";

/** The operator submission for a question's answer. */
export const answerRequest = (id: string) => `answer-${id}`;

export function escapeOriginMarkers(content: string): string {
  return content.replaceAll("[recurse-origin:", "[recurse-origin-quoted:");
}
