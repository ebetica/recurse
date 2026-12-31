// Accepts built-page error relays only from the watched iframe. Errors display
// as text, go to the owning agent on their own within the server's limit, can
// be sent by hand, and reload on request.
import { page as viewer, guest, backendFor, DRAFT } from "./services.js";
import { html, render } from "lit";
import { parseConversationId } from "recurse/api";
import {
  MAX_ERROR_REPORTS,
  MAX_PAGE_ERRORS,
  pageErrorReport,
  type PageError,
} from "../protocol";
import { artifactOnlyView } from "./only-view.js";
import { pageErrorText, type ArtifactInfo } from "./model.js";
import { reloadAppFrame } from "./app-state-bridge.js";
import type { ArtifactEl } from "./artifact-state.js";
import { commentRecipient, otherMaker } from "./maker.js";

interface Watch {
  pane: ArtifactEl;
  info: ArtifactInfo;
  frame: HTMLIFrameElement;
  strip: HTMLElement;
  // Whether the user has this App open; a closed pane keeps its App running.
  active: () => boolean;
  errors: string[];
  send: "idle" | "sending" | "sent" | "failed";
  // Fences sends and automatic reports, so an answer applies only to its errors.
  errorsSeq: number;
  sendSeq: number;
  // Errors gathered for the next automatic report.
  unreported: PageError[];
  reported: string;
  timer?: number;
}

const REPORT_DELAY_MS = 2_000;
// Blocked loads are shown but aren't uncaught errors.
const BLOCKED = "The sandbox blocked ";

const watches = new Set<Watch>();

export function watchErrors(signal: AbortSignal) {
  window.addEventListener("message", onMessage, { signal });
  signal.addEventListener(
    "abort",
    () => {
      for (const watch of watches) clearTimeout(watch.timer);
      watches.clear();
    },
    { once: true },
  );
}

function onMessage(event: MessageEvent): void {
  for (const watch of watches) {
    if (!watch.frame.isConnected) {
      clearTimeout(watch.timer);
      watches.delete(watch);
      continue;
    }
    if (event.source !== watch.frame.contentWindow) continue;
    const text = pageErrorText(event.data);
    if (
      text === null ||
      watch.errors.includes(text) ||
      watch.errors.length >= MAX_PAGE_ERRORS
    )
      return;
    watch.errors.push(text);
    watch.errorsSeq++;
    if (watch.send === "sent") watch.send = "idle";
    watch.reported = "";
    if (canReport(watch) && !text.startsWith(BLOCKED)) {
      if (!watch.unreported.length) {
        const agent = watch.pane._rs.agentId!;
        const version = watch.info.version!;
        watch.timer = window.setTimeout(
          () => void reportErrors(watch, agent, version),
          REPORT_DELAY_MS,
        );
      }
      // The server checks `at`, which Apps built before it existed don't send.
      const { recurseArtifactErrorAt: at = [] } = event.data as {
        recurseArtifactErrorAt?: PageError["at"];
      };
      watch.unreported.push({ text, at });
    }
    renderStrip(watch);
    return;
  }
}

/** Only the current version, open in its agent's pane, reports on its own. */
function canReport({ info, pane, active }: Watch): boolean {
  const { agentId, selectedVersion } = pane._rs;
  return (
    !guest &&
    !artifactOnlyView() &&
    active() &&
    agentId !== DRAFT &&
    !!info.version &&
    (!selectedVersion || selectedVersion === info.version)
  );
}

/** Tell the App's agent about new errors; the server sends each one once. */
async function reportErrors(
  watch: Watch,
  agent: string,
  version: string,
): Promise<void> {
  const errors = watch.unreported.splice(0);
  if (!errors.length) return;
  const { label, cid } = parseConversationId(agent);
  const errorsSeq = watch.errorsSeq;
  const response = await backendFor(agent)
    .call("POST /api/artifacts/{artifact_id}/errors", {
      params: { artifact_id: watch.info.id },
      query: { agent: cid },
      body: { version, errors },
    })
    .catch(() => null);
  const name =
    (otherMaker(agent, watch.info) ?? viewer.agent(agent))?.title ||
    "its agent";
  const answer = (await response?.json().catch(() => null)) as {
    sent?: boolean;
    detail?: unknown;
  } | null;
  let reported = `Couldn't send to ${name}`;
  if (answer?.sent)
    reported = `${errors.length === 1 ? "Error" : "Errors"} sent to ${name}`;
  else if (answer?.sent === false)
    reported = `Not sent: ${name} already got ${MAX_ERROR_REPORTS} error reports since your last message`;
  else if (label && response?.status === 404)
    reported = ""; // An older connected backend can't take reports.
  else if (typeof answer?.detail === "string")
    reported = `Not sent: ${answer.detail}`;
  if (watch.errorsSeq !== errorsSeq) return;
  watch.reported = reported;
  renderStrip(watch);
}

async function sendErrors(watch: Watch): Promise<void> {
  const owner = commentRecipient(watch.pane._rs.agentId, watch.info.id);
  if (!owner || owner === DRAFT || watch.send === "sending") return;
  const errors = [...watch.errors];
  // A new revision, so a report still being answered shows no notice.
  const errorsSeq = ++watch.errorsSeq,
    sendSeq = ++watch.sendSeq;
  const version = watch.pane._rs.selectedVersion || watch.info.version || "";
  clearTimeout(watch.timer);
  watch.unreported = [];
  watch.reported = "";
  watch.send = "sending";
  renderStrip(watch);
  const ok = await viewer.send(
    owner,
    pageErrorReport(watch.info, version, errors),
  );
  if (watch.sendSeq !== sendSeq) return;
  watch.send = watch.errorsSeq !== errorsSeq ? "idle" : ok ? "sent" : "failed";
  renderStrip(watch);
}

function reload(watch: Watch): void {
  clearTimeout(watch.timer);
  watch.errors = [];
  watch.unreported = [];
  watch.reported = "";
  watch.errorsSeq++;
  watch.send = "idle";
  renderStrip(watch);
  reloadAppFrame(watch.frame);
}

function renderStrip(watch: Watch): void {
  const count = watch.errors.length;
  const label = {
    idle: "Send to agent",
    sending: "Sending…",
    sent: "Sent",
    failed: "Failed — retry",
  }[watch.send];
  render(
    count
      ? html`<div class="artifact-errors-head">
            <strong
              >${count === 1
                ? "The page raised an error"
                : `The page raised ${count} errors`}</strong
            >
            <span class="artifact-errors-spacer"></span>
            <button
              class="btn sm artifact-errors-send"
              @click=${() => void sendErrors(watch)}
              ?disabled=${watch.send === "sending" || watch.send === "sent"}
            >
              ${label}
            </button>
            <button
              class="btn sm artifact-errors-reload"
              @click=${() => reload(watch)}
            >
              Reload
            </button>
          </div>
          ${watch.reported
            ? html`<div class="artifact-notice">${watch.reported}</div>`
            : ""}
          <ul class="artifact-errors-list">
            ${watch.errors.map((error) => html`<li>${error}</li>`)}
          </ul>`
      : html``,
    watch.strip,
  );
  watch.strip.hidden = !count;
}

/** Watch `frame` for page errors and show them in `strip`. */
export function watchPageErrors(
  pane: ArtifactEl,
  info: ArtifactInfo,
  frame: HTMLIFrameElement,
  strip: HTMLElement,
  active: () => boolean,
): void {
  for (const old of watches)
    if (!old.frame.isConnected) {
      clearTimeout(old.timer);
      watches.delete(old);
    }

  const watch: Watch = {
    pane,
    info,
    frame,
    strip,
    active,
    errors: [],
    send: "idle",
    errorsSeq: 0,
    sendSeq: 0,
    unreported: [],
    reported: "",
  };
  watches.add(watch);
  renderStrip(watch);
}
