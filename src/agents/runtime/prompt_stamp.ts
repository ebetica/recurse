// Provider-facing provenance for user and hidden messages. Trusted origin and
// sender metadata are kept separate from escaped message text; neither text nor
// hidden-context values may forge Recurse or platform reminder markers.
// Remote agent ids have exactly one validated backend-label suffix.
import { escapeReminderMarkers } from "../../reminder_text";
import { cleanPersonName } from "../../shared/person_name";
import {
  escapeOriginMarkers,
  MESSAGE_ORIGINS,
  SENDER_STAMP,
} from "../../shared/message_origins";
import { COMMENT_REPLY_LINE, SIDE_QUESTION_LINE } from "../view";

const DELIVERY = "[recurse-delivery:";
const DELIVERY_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const SENDER_ID = new RegExp(`^(?:${SENDER_STAMP})$`);
const ORIGINS: ReadonlySet<string> = new Set(MESSAGE_ORIGINS);
const PYTHON_SPACE =
  /^[\t-\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t-\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/gu;
const strip = (value: string) => value.replace(PYTHON_SPACE, "");

function escapeMarkers(content: string): string {
  return content.replaceAll(DELIVERY, "[recurse-delivery-quoted:");
}
export function trailerLine(deliveryId: unknown): string | null {
  return typeof deliveryId === "string" && DELIVERY_ID.test(deliveryId)
    ? `${DELIVERY}${deliveryId}]`
    : null;
}
function escapeSenderMarkers(content: string): string {
  return content
    .replaceAll("[recurse-note:", "[recurse-note-quoted:")
    .replaceAll("[recurse-comments:", "[recurse-comments-quoted:")
    .replaceAll("[recurse-side-question:", "[recurse-side-question-quoted:")
    .replaceAll("[recurse-from-name:", "[recurse-from-name-quoted:")
    .replaceAll("[recurse-from:", "[recurse-from-quoted:");
}
export function senderLines(sender: unknown, senderName: unknown): string[] {
  if (typeof sender !== "string" || !SENDER_ID.test(sender)) return [];
  const lines = [`[recurse-from: ${sender}]`];
  if (typeof senderName === "string" && strip(senderName))
    lines.push(
      `[recurse-from-name: ${Array.from(strip(senderName)).slice(0, 256).join("")}]`,
    );
  return lines;
}
/** The user origin has no sender id, only the name the person typed, if any. */
function personLines(name: unknown): string[] {
  const clean = cleanPersonName(name);
  return clean === null ? [] : [`[recurse-from-name: ${clean}]`];
}
function truthy(value: unknown): boolean {
  if (
    value === null ||
    value === undefined ||
    value === false ||
    value === 0 ||
    value === ""
  )
    return false;
  if (Array.isArray(value)) return value.length !== 0;
  if (typeof value === "object") return Object.keys(value).length !== 0;
  return true;
}
export function messageOrigin(
  message: Record<string, unknown>,
  recipient: string | null,
): string {
  const ingress = message._ingress;
  const normalized =
    ingress !== null && typeof ingress === "object" && !Array.isArray(ingress)
      ? (ingress as Record<string, unknown>).origin
      : null;
  if (
    normalized !== null &&
    normalized !== undefined &&
    typeof normalized !== "string"
  )
    throw new Error("ingress origin must be a string");
  if (typeof normalized === "string" && ORIGINS.has(normalized))
    return normalized;
  const explicit = message.origin;
  if (
    explicit !== null &&
    explicit !== undefined &&
    typeof explicit !== "string"
  )
    throw new Error("origin must be a string");
  if (typeof explicit === "string" && ORIGINS.has(explicit)) return explicit;
  if (truthy(message.from) && message.from !== recipient) return "agent";
  if (message.source === "spawn" || message.source === "report") return "agent";
  return "platform";
}
export function formatUserMessages(
  messages: readonly Record<string, unknown>[],
  recipient: string | null = null,
  sideQuestion = false,
  notes: (text: string) => readonly string[] = () => [],
): string {
  const rendered: string[] = [];
  for (const message of messages) {
    if (typeof message.content !== "string")
      throw new Error("message content must be a string");
    let content = escapeReminderMarkers(
      escapeMarkers(escapeSenderMarkers(escapeOriginMarkers(message.content))),
    );
    const trailer = trailerLine(message._delivery_id);
    if (trailer !== null) content += `\n${trailer}`;
    const origin = messageOrigin(message, recipient);
    rendered.push(
      [
        `[recurse-origin: ${origin === "operator" ? "user" : origin}]`,
        ...(origin === "operator" && !message.from
          ? personLines(message.from_name)
          : senderLines(message.from, message.from_name)),
        ...(sideQuestion ? [SIDE_QUESTION_LINE] : []),
        ...(origin === "operator"
          ? notes(message.content).map((note) =>
              note === COMMENT_REPLY_LINE ? note : `[recurse-note: ${note}]`,
            )
          : []),
      ].join("\n") + `\n${content}`,
    );
  }
  return rendered.join("\n\n");
}
export function stampMessage(
  message: Record<string, unknown>,
  recipient: string | null,
  sideQuestion = false,
  notes: (text: string) => readonly string[] = () => [],
): string {
  return formatUserMessages([message], recipient, sideQuestion, notes);
}
export function formatHiddenMessages(
  userMessage: string,
  ...hiddenMessages: (string | null | undefined)[]
): string {
  const hidden = hiddenMessages
    .filter((item): item is string => !!item)
    .map((item) =>
      escapeMarkers(escapeSenderMarkers(escapeOriginMarkers(item))),
    )
    .join("\n\n");
  const prefix = hidden ? `${hidden}\n\n## Message\n` : "## Message\n";
  return prefix + escapeReminderMarkers(userMessage);
}
