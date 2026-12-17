// Share links let someone without the password read one agent's subtree
// (src/web/share_links.ts). The create sheet shows a new link once; closing it
// drops the secret from the page, and rows only ever carry public metadata.
import { call } from "../api.js";
import type { ShareLinkRow } from "../../src/shared/api/index.js";
import { lastSeen } from "../backends/index.js";
import { parseConversationId } from "../backends/conversation-id/index.js";
import { askToConfirm } from "../confirm-dialog.js";
import { state } from "../state.js";
import { copyText } from "../tool_details.js";
import { settingsDetail } from "./layout.js";

const EXPIRIES = [
  ["1", "1 day"],
  ["7", "7 days"],
  ["30", "30 days"],
  ["never", "Never"],
] as const;

const detailOf = async (response: Response): Promise<string> => {
  const data = (await response.json().catch(() => ({}))) as {
    detail?: unknown;
  };
  const detail =
    typeof data.detail === "string" ? data.detail : "Request failed";
  return detail.charAt(0).toUpperCase() + detail.slice(1);
};

const field = (label: string, input: HTMLElement) => {
  const wrap = document.createElement("label");
  wrap.className = "item field";
  wrap.textContent = label;
  input.setAttribute("aria-label", label);
  wrap.append(input);
  return wrap;
};

const expiryText = (link: ShareLinkRow): string => {
  if (!link.live) return "not working";
  if (link.expires === null) return "never expires";
  const days = Math.ceil((link.expires - Date.now() / 1000) / 86400);
  return days <= 1 ? "expires within a day" : `expires in ${days} days`;
};

export function buildShareLinks(body: HTMLElement): void {
  body.className = "api-keys share-links";
  const heading = document.createElement("h4");
  heading.textContent = "Share links";
  const list = document.createElement("div");
  list.className = "group";
  list.hidden = true;
  const message = document.createElement("p");
  message.className = "msg err";
  message.setAttribute("role", "status");
  message.hidden = true;
  const description = document.createElement("p");
  description.className = "remotes-description";
  description.textContent =
    "Links created here share all messages from the selected agent and its subagents. Artifact links share only the version shown.";
  const add = document.createElement("div");
  body.append(heading, list, message, add, description);

  const refresh = async () => {
    const response = await call("GET /api/settings/share-links");
    if (!response.ok) {
      message.textContent = await detailOf(response);
      message.hidden = false;
      return;
    }
    const links = await response.json();
    message.hidden = true;
    list.hidden = !links.length;
    list.replaceChildren(...links.map(row));
  };

  const row = (link: ShareLinkRow) => {
    const entry = document.createElement("div");
    entry.className = "api-key-row share-link-row";
    entry.dataset.id = link.id;
    const info = document.createElement("div");
    info.className = "remote-info";
    const name = document.createElement("strong");
    name.textContent = link.label;
    const status = document.createElement("div");
    status.textContent = [
      link.artifact
        ? `Artifact only · version ${link.version?.slice(0, 8)}`
        : (link.agent.title ?? "Untitled agent"),
      link.can_message ? "can message" : "read only",
      expiryText(link),
      link.last_used === null
        ? "not used yet"
        : `used ${lastSeen(link.last_used).replace(/^last seen /, "")}`,
    ].join(" · ");
    info.append(name, status);
    const revoke = document.createElement("button");
    revoke.type = "button";
    revoke.className = "btn danger";
    revoke.textContent = "Revoke";
    revoke.setAttribute("aria-label", `Revoke ${link.label}`);
    revoke.onclick = async () => {
      if (
        !(await askToConfirm({
          title: `Revoke share link ${link.label}? People using it lose access.`,
          keep: "Keep link",
          confirm: "Revoke link",
        }))
      )
        return;
      revoke.disabled = true;
      const response = await call("DELETE /api/settings/share-links/{id}", {
        params: { id: link.id },
      });
      if (!response.ok) {
        revoke.disabled = false;
        revoke.textContent = "Revoke failed — retry";
        return;
      }
      await refresh();
    };
    entry.append(info, revoke);
    return entry;
  };

  const form = document.createElement("form");
  form.className = "remote-add";
  form.autocomplete = "off";
  const fields = document.createElement("div");
  fields.className = "group";
  const label = document.createElement("input");
  label.required = true;
  label.maxLength = 64;
  const agent = document.createElement("select");
  agent.required = true;
  const canMessage = document.createElement("input");
  canMessage.type = "checkbox";
  const messageField = document.createElement("label");
  messageField.className = "item field share-link-check";
  messageField.append(canMessage, "Visitors can send messages");
  const expiry = document.createElement("fieldset");
  expiry.className = "item field share-link-expiry";
  const legend = document.createElement("legend");
  legend.textContent = "Expires after";
  expiry.append(legend);
  for (const [value, text] of EXPIRIES) {
    const option = document.createElement("label");
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "share-link-expiry";
    radio.value = value;
    radio.defaultChecked = value === "7";
    option.append(radio, text);
    expiry.append(option);
  }
  const formMessage = message.cloneNode() as HTMLElement;
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.className = "primary";
  submit.textContent = "Create link";
  const actions = document.createElement("div");
  actions.className = "item actions";
  actions.append(submit);
  fields.append(
    field("Label", label),
    field("Agent", agent),
    messageField,
    expiry,
    actions,
  );
  form.append(formMessage, fields);

  const shown = document.createElement("div");
  shown.className = "api-key-shown";
  shown.hidden = true;
  const secret = document.createElement("input");
  secret.readOnly = true;
  secret.spellcheck = false;
  secret.className = "api-key-secret";
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "btn primary";
  copy.textContent = "Copy";
  const copied = document.createElement("p");
  copied.setAttribute("role", "status");
  const once = document.createElement("p");
  once.className = "remotes-description";
  once.textContent = "Copy this link now. It won't be shown again.";
  const copyRow = document.createElement("div");
  copyRow.className = "api-key-copy";
  copyRow.append(copied, copy);
  shown.append(field("New link", secret), once, copyRow);
  copy.onclick = async () => {
    copied.textContent = (await copyText(secret.value))
      ? "Copied"
      : "Could not copy; select the link and copy it";
  };
  add.append(form, shown);
  settingsDetail(add, "Create link");
  const sheet = add.querySelector("dialog")!;
  const loadAgents = () => {
    const chosen = agent.value || state.selectedId;
    agent.replaceChildren();
    const local = Object.values(state.nodes)
      .filter((node) => !node.side_of && !parseConversationId(node.id).label)
      .sort((a, b) => (a.title || "").localeCompare(b.title || ""));
    for (const node of local) {
      const option = document.createElement("option");
      option.value = node.id;
      option.textContent = node.title || "Untitled agent";
      option.selected = node.id === chosen;
      agent.append(option);
    }
    agent.disabled = submit.disabled = !local.length;
  };
  add
    .querySelector<HTMLElement>(":scope > .settings-row")!
    .addEventListener("click", loadAgents);
  sheet.addEventListener("close", () => {
    secret.value = "";
    copied.textContent = "";
    shown.hidden = true;
    form.hidden = false;
    form.reset();
  });
  form.onsubmit = async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      const days = new FormData(form).get("share-link-expiry");
      const response = await call("POST /api/settings/share-links", {
        body: {
          label: label.value,
          agent: agent.value,
          can_message: canMessage.checked,
          expires_days: days === "never" ? null : Number(days),
        },
      });
      if (!response.ok) {
        formMessage.textContent = await detailOf(response);
        formMessage.hidden = false;
        return;
      }
      formMessage.hidden = true;
      secret.value = new URL((await response.json()).path, location.href).href;
      form.hidden = true;
      shown.hidden = false;
      copy.focus();
      void refresh();
    } finally {
      submit.disabled = false;
    }
  };
  void refresh();
}
