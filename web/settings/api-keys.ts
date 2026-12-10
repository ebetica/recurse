// API keys let a program outside Recurse drive one top-level agent's tree
// (src/auth/api_keys.ts). The create sheet shows a new key once; closing it
// drops the key from the page, and rows only ever carry public metadata.
import { call } from "../api.js";
import type { ApiKeyRow } from "../../src/shared/api/index.js";
import { lastSeen } from "../backends/index.js";
import { askToConfirm } from "../confirm-dialog.js";
import { copyText } from "../tool_details.js";
import { settingsDetail } from "./layout.js";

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

export function buildApiKeys(body: HTMLElement): void {
  body.className = "api-keys";
  const heading = document.createElement("h4");
  heading.textContent = "API keys";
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
    "Anyone with this key can read and message this agent and its subagents and create subagents under it.";
  const add = document.createElement("div");
  body.append(heading, list, message, add, description);

  const refresh = async () => {
    list.setAttribute("aria-busy", "true");
    const response = await call("GET /api/settings/api-keys");
    if (!response.ok) {
      message.textContent = await detailOf(response);
      message.hidden = false;
      return;
    }
    const keys = await response.json();
    message.hidden = true;
    list.hidden = !keys.length;
    const focused = list.contains(document.activeElement);
    list.replaceChildren(...keys.map(row));
    if (focused && !list.contains(document.activeElement))
      add.querySelector<HTMLElement>(":scope > .settings-row")?.focus();
    list.setAttribute("aria-busy", "false");
  };

  const row = (key: ApiKeyRow) => {
    const entry = document.createElement("div");
    entry.className = "api-key-row";
    entry.dataset.id = key.id;
    const info = document.createElement("div");
    info.className = "remote-info";
    const name = document.createElement("strong");
    name.textContent = key.name;
    const status = document.createElement("div");
    status.textContent = [
      key.agent.title ?? "Untitled agent",
      key.last_used === null
        ? "not used yet"
        : `used ${lastSeen(key.last_used).replace(/^last seen /, "")}${key.last_client ? ` from ${key.last_client}` : ""}`,
    ].join(" · ");
    info.append(name, status);
    if (key.inert) {
      const inert = document.createElement("p");
      inert.className = "msg err";
      inert.textContent = `Not working: ${key.inert}`;
      info.append(inert);
    }
    const revoke = document.createElement("button");
    revoke.type = "button";
    revoke.className = "btn danger";
    revoke.textContent = "Revoke";
    revoke.setAttribute("aria-label", `Revoke ${key.name}`);
    revoke.onclick = async () => {
      if (
        !(await askToConfirm({
          title: `Revoke API key ${key.name}? Programs using it stop working.`,
          keep: "Keep key",
          confirm: "Revoke key",
        }))
      )
        return;
      revoke.disabled = true;
      const response = await call("DELETE /api/settings/api-keys/{id}", {
        params: { id: key.id },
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
  const name = document.createElement("input");
  name.required = true;
  name.pattern = "[A-Za-z0-9._\\-]{1,32}";
  name.maxLength = 32;
  name.spellcheck = false;
  const agent = document.createElement("select");
  agent.required = true;
  const maxAgents = document.createElement("input");
  maxAgents.type = "number";
  maxAgents.min = "1";
  maxAgents.max = "1000";
  maxAgents.value = "50";
  maxAgents.required = true;
  const formMessage = message.cloneNode() as HTMLElement;
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.className = "primary";
  submit.textContent = "Create key";
  const actions = document.createElement("div");
  actions.className = "item actions";
  actions.append(submit);
  fields.append(
    field("Name", name),
    field("Agent", agent),
    field("Most agents in its tree", maxAgents),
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
  once.textContent = "Copy this key now. It won't be shown again.";
  const copyRow = document.createElement("div");
  copyRow.className = "api-key-copy";
  copyRow.append(copied, copy);
  shown.append(field("New key", secret), once, copyRow);
  copy.onclick = async () => {
    copied.textContent = (await copyText(secret.value))
      ? "Copied"
      : "Could not copy; select the key and copy it";
  };
  add.append(form, shown);
  settingsDetail(add, "Create key");
  const sheet = add.querySelector("dialog")!;
  const loadAgents = async () => {
    agent.replaceChildren();
    const response = await call("GET /api/settings/api-keys/agents");
    const agents = response.ok ? await response.json() : [];
    for (const each of agents) {
      const option = document.createElement("option");
      option.value = each.id;
      option.textContent = each.title ?? "Untitled agent";
      agent.append(option);
    }
    agent.disabled = submit.disabled = !agents.length;
    formMessage.textContent = agents.length
      ? ""
      : "No agent can take a key. Give a top-level agent a permission set that limits messages to family or tree and allows no remote subagents.";
    formMessage.hidden = !formMessage.textContent;
  };
  add
    .querySelector<HTMLElement>(":scope > .settings-row")!
    .addEventListener("click", () => void loadAgents());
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
      const response = await call("POST /api/settings/api-keys", {
        body: {
          name: name.value,
          agent: agent.value,
          max_agents: Number(maxAgents.value),
        },
      });
      if (!response.ok) {
        formMessage.textContent = await detailOf(response);
        formMessage.hidden = false;
        return;
      }
      secret.value = (await response.json()).key;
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
