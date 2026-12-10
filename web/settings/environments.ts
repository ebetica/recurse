// Environments agents run commands on: each row shows its address, connection and
// certificate fingerprint. The token is sent once to add an environment and never
// kept in the page.
import { call } from "../api.js";
import { askToConfirm } from "../confirm-dialog.js";
import { rememberEnvironments, type Environment } from "../environments.js";
import { state as app } from "../state.js";
import { settingsDetail } from "./layout.js";

const POLL_MS = 5000;

function connection(environment: Environment): {
  text: string;
  error: boolean;
} {
  if (environment.status === "connected")
    return {
      text: environment.release
        ? `Connected · ${environment.release}`
        : "Connected",
      error: false,
    };
  if (environment.status === "connecting")
    return { text: "Connecting…", error: false };
  const reason = environment.reason
    ? environment.reason.charAt(0).toUpperCase() + environment.reason.slice(1)
    : "";
  return {
    text: reason ? `Not connected: ${reason}` : "Not connected",
    error: true,
  };
}

async function detail(response: Response, fallback: string): Promise<string> {
  try {
    const text = ((await response.json()) as { detail?: string }).detail;
    return text ? text.charAt(0).toUpperCase() + text.slice(1) : fallback;
  } catch {
    return fallback;
  }
}

export function buildEnvironmentsSection(body: HTMLElement): void {
  body.className = "environments-settings";
  const list = document.createElement("div");
  list.className = "group environment-list";
  const message = document.createElement("p");
  message.className = "msg";
  message.setAttribute("role", "status");
  message.hidden = true;
  const say = (target: HTMLElement, text: string, error = false) => {
    target.textContent = text;
    target.classList.toggle("err", error);
    target.hidden = !text;
  };

  const add = document.createElement("div");
  const form = document.createElement("form");
  form.className = "remote-add";
  form.autocomplete = "off";
  const formMessage = message.cloneNode() as HTMLElement;
  const fields = document.createElement("div");
  fields.className = "group";
  const inputs = ["Label", "Address", "Token"].map((name, index) => {
    const field = document.createElement("label");
    field.className = "item field";
    field.textContent = name;
    const input = document.createElement("input");
    input.name = ["label", "address", "token"][index]!;
    input.type = ["text", "url", "password"][index]!;
    input.required = true;
    input.spellcheck = false;
    if (index === 0) {
      input.pattern = "[a-z0-9][a-z0-9\\-]{0,62}";
      input.maxLength = 63;
      input.title = "Up to 63 lowercase letters, digits or dashes";
    }
    if (index === 1) input.placeholder = "https://host:8100#sha256=…";
    if (index === 2) {
      input.autocomplete = "off";
      input.setAttribute("data-1p-ignore", "true");
      input.setAttribute("data-lpignore", "true");
      input.setAttribute("data-bwignore", "true");
      input.maxLength = 4096;
    }
    field.append(input);
    fields.append(field);
    return input;
  });
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.className = "primary";
  submit.textContent = "Add environment";
  const actions = document.createElement("div");
  actions.className = "item actions";
  actions.append(submit);
  fields.append(actions);
  form.append(formMessage, fields);
  add.append(form);
  const addDetail = settingsDetail(add, "Add an environment");
  body.append(list, message, add);

  let revision = 0;
  const paint = (rows: Environment[]) => {
    list.hidden = rows.length === 0;
    list.replaceChildren(...rows.map(row));
  };
  const refresh = async (): Promise<void> => {
    const current = ++revision;
    try {
      const response = await call("GET /api/v1/environments");
      if (!response.ok)
        throw new Error(await detail(response, "Could not load environments"));
      const rows = (await response.json()).environments;
      if (current !== revision) return;
      rememberEnvironments(rows);
      if (!list.contains(document.activeElement)) paint(rows);
      if (message.classList.contains("err")) say(message, "");
    } catch (error) {
      if (current === revision)
        say(
          message,
          (error as Error).message || "Could not load environments",
          true,
        );
    }
  };
  const row = (environment: Environment): HTMLElement => {
    const item = document.createElement("div");
    item.className = "remote-entry environment-entry";
    item.dataset.environment = environment.label;
    const info = document.createElement("div");
    info.className = "remote-info";
    const state = connection(environment);
    const status = document.createElement("p");
    status.className = "msg environment-status";
    say(status, state.text, state.error);
    const address = document.createElement("div");
    address.textContent = environment.address;
    info.append(address);
    if (environment.fingerprint) {
      const print = document.createElement("div");
      print.className = "environment-fingerprint";
      print.textContent = `SHA-256 ${environment.fingerprint}`;
      info.append(print);
    }
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "settings-row danger";
    remove.textContent = "Remove";
    remove.setAttribute("aria-label", `Remove ${environment.label}`);
    remove.onclick = async () => {
      const confirmed = await askToConfirm({
        title: `Remove ${environment.label}? Agents placed on it stop running commands until it's added again.`,
        keep: "Keep",
        confirm: "Remove",
      });
      if (!confirmed) return;
      remove.disabled = true;
      try {
        const response = await call("DELETE /api/v1/environments/{label}", {
          params: { label: environment.label },
        });
        if (!response.ok)
          throw new Error(await detail(response, "Remove failed"));
        const data = await response.json();
        const agents = data.agents;
        say(
          message,
          [
            data.forgotten
              ? ""
              : `Removed ${environment.label}. It was not reachable, so it still lists this Recurse.`,
            agents.length === 0
              ? ""
              : `${agents.length} ${agents.length === 1 ? "agent" : "agents"} still on ${environment.label}: ${agents.map((id) => app.nodes[id]?.title || id).join(", ")}.`,
          ]
            .filter(Boolean)
            .join(" "),
        );
        remove.blur();
        await refresh();
      } catch (error) {
        say(status, (error as Error).message, true);
        remove.disabled = false;
      }
    };
    const heading = document.createElement("div");
    heading.className = "row";
    const buttons = document.createElement("span");
    buttons.className = "remote-buttons";
    buttons.append(remove);
    heading.append(info);
    item.append(status, heading, buttons);
    list.append(item);
    settingsDetail(item, environment.label, () => state.text);
    return item;
  };

  form.onsubmit = async (event) => {
    event.preventDefault();
    submit.disabled = true;
    submit.textContent = "Adding…";
    say(formMessage, "");
    const payload = {
      label: inputs[0]!.value.trim(),
      address: inputs[1]!.value.trim(),
      token: inputs[2]!.value.trim(),
    };
    inputs[2]!.value = "";
    try {
      const response = await call("POST /api/v1/environments", {
        body: payload,
      });
      if (!response.ok) throw new Error(await detail(response, "Add failed"));
      form.reset();
      addDetail.close();
      await refresh();
    } catch (error) {
      say(formMessage, (error as Error).message, true);
      addDetail.refresh();
    } finally {
      payload.token = "";
      submit.disabled = false;
      submit.textContent = "Add environment";
    }
  };

  const tick = async (first: boolean) => {
    if (!body.isConnected && !first) return;
    const overlay = document.querySelector("#settings-overlay");
    if (first || overlay?.classList.contains("on")) await refresh();
    if (body.isConnected) setTimeout(() => void tick(false), POLL_MS);
  };
  void tick(true);
}
