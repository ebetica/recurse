// Environments agents run commands on: each row shows its address, connection and
// certificate fingerprint; a launched one also its launcher, agent, state and last
// error. The token is sent once to add an environment and never kept in the page.
import type { ApiReply } from "recurse/api";
import type { PluginWeb, SettingsDetail } from "recurse/plugin";

type List = ApiReply<"GET /api/v1/environments">;
type Environment = List["environments"][number];
type LaunchedEnvironment = List["launched"][number];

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

const LAUNCHED_STATES: Record<LaunchedEnvironment["state"], string> = {
  placed: "Not started",
  starting: "Starting…",
  running: "Running",
  suspended: "Suspended",
  stopping: "Stopping…",
};

async function detail(response: Response, fallback: string): Promise<string> {
  try {
    const text = ((await response.json()) as { detail?: string }).detail;
    return text ? text.charAt(0).toUpperCase() + text.slice(1) : fallback;
  } catch {
    return fallback;
  }
}

export default function (page: PluginWeb) {
  page.wrap("settings.sections", (next) => (remote) => {
    const sections = next(remote);
    if (remote) return sections;
    const after =
      sections.findIndex(
        (s) => s.cat === "agents" && s.title === "Permissions",
      ) + 1;
    return sections.toSpliced(after, 0, {
      title: "Environments",
      cat: "agents",
      build(body, detail) {
        buildEnvironmentsSection(body, page, detail);
      },
    });
  });
}

function buildEnvironmentsSection(
  body: HTMLElement,
  page: PluginWeb,
  settingsDetail: SettingsDetail,
): void {
  const { call } = page.remote("");
  body.innerHTML = `<style hidden>
.environments-settings .environment-fingerprint { font-family: var(--font-mono); }
@media (pointer: coarse) { .environments-settings :is(button.primary, input) { min-height: 44px; min-width: 44px; } }
</style>`;
  body.className = "environments-settings settings-row-group";
  const list = document.createElement("div");
  list.className = "group environment-list";
  list.hidden = true;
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
  const addDetail = settingsDetail("Add an environment", undefined, add);
  body.append(list, message, add);

  const launchers = document.createElement("p");
  launchers.className = "msg environment-launchers";
  launchers.hidden = true;
  list.after(launchers);

  interface View {
    label: string;
    text: string;
    error: boolean;
    info: HTMLElement[];
    verb: "Remove" | "Stop";
    question: string;
    usable: boolean | null;
  }
  const line = (text: string, className = "", tag = "div") => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    element.textContent = text;
    return element;
  };
  const configured = (environment: Environment): View => ({
    label: environment.label,
    ...connection(environment),
    info: [
      line(environment.address),
      ...(environment.fingerprint
        ? [
            line(
              `SHA-256 ${environment.fingerprint}`,
              "environment-fingerprint",
            ),
          ]
        : []),
    ],
    verb: "Remove",
    question: `Remove ${environment.label}? Agents placed on it stop running commands until it's added again.`,
    usable: true,
  });
  const launchedView = (
    box: LaunchedEnvironment,
    environment: Environment | undefined,
  ): View => ({
    label: box.label,
    ...(box.state === "running" &&
    environment !== undefined &&
    environment.status !== "connected"
      ? connection(environment)
      : box.state === "placed" && box.error
        ? { text: "Start failed", error: true }
        : { text: LAUNCHED_STATES[box.state], error: false }),
    info: [
      line(
        `Started by launcher ${box.launcher} for ${page.agent(box.agent)?.title || box.agent}`,
      ),
      ...(box.state === "placed" || box.state === "suspended"
        ? [
            line(
              `${box.state === "placed" ? "Starts" : "Resumes"} when its agent next runs a command`,
            ),
          ]
        : []),
      ...(environment ? [line(environment.address)] : []),
      ...(box.error
        ? [line(`Last error: ${box.error}`, "msg err environment-error", "p")]
        : []),
    ],
    verb: "Stop",
    question: `Stop ${box.label}? Its launcher shuts the computer down, and files on it that were not saved elsewhere are lost. If its agent runs another command, the launcher starts a new computer for it.`,
    usable:
      box.state === "placed"
        ? null
        : environment !== undefined &&
          (box.state === "running" || box.state === "suspended"),
  });
  const shown = new Map<
    string,
    { item: HTMLElement; update(view: View): void; close(): void }
  >();
  const build = (first: View): HTMLElement => {
    let view = first;
    const item = document.createElement("div");
    item.className = "remote-entry environment-entry";
    item.dataset.environment = view.label;
    const status = document.createElement("p");
    status.className = "msg environment-status";
    const info = document.createElement("div");
    info.className = "remote-info";
    const action = removal(view.label, view.verb, () => view.question, status);
    const heading = document.createElement("div");
    heading.className = "row";
    heading.append(info);
    const buttons = document.createElement("span");
    buttons.className = "remote-buttons";
    buttons.append(action);
    item.append(status, heading, buttons);
    const details = settingsDetail(view.label, () => view.text, item);
    const update = (next: View) => {
      view = next;
      say(status, view.text, view.error);
      info.replaceChildren(...view.info);
      action.hidden = view.usable === null;
      action.disabled = view.usable !== true || "busy" in action.dataset;
      details.refresh();
    };
    update(view);
    shown.set(view.label, { item, update, close: details.close });
    return item;
  };

  let revision = 0;
  const paint = (
    rows: Environment[],
    names: string[],
    launched: LaunchedEnvironment[],
  ) => {
    const views = [
      ...rows.filter((environment) => !environment.launcher).map(configured),
      ...launched.map((box) =>
        launchedView(
          box,
          rows.find((environment) => environment.label === box.label),
        ),
      ),
    ];
    const labels = new Set(views.map((view) => view.label));
    let lostFocus = false;
    for (const [label, row] of shown)
      if (!labels.has(label)) {
        lostFocus ||= row.item.contains(document.activeElement);
        row.close();
        row.item.remove();
        shown.delete(label);
      }
    views.forEach((view, index) => {
      const row = shown.get(view.label);
      row?.update(view);
      const item = row?.item ?? build(view);
      if (list.children[index] !== item)
        list.insertBefore(item, list.children[index] ?? null);
    });
    list.hidden = list.childElementCount === 0;
    if (lostFocus)
      (
        list.querySelector<HTMLElement>(":scope > * > .settings-row") ??
        add.querySelector<HTMLElement>(".settings-row")
      )?.focus();
    say(launchers, names.length === 0 ? "" : `Launchers: ${names.join(", ")}`);
  };
  const refresh = async (): Promise<void> => {
    const current = ++revision;
    try {
      const response = await call(
        "GET /api/v1/environments",
        {},
        { idleMs: 30_000 },
      );
      if (!response.ok)
        throw new Error(await detail(response, "Could not load environments"));
      const data = await response.json();
      if (current !== revision) return;
      paint(data.environments, data.launchers, data.launched);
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
  const removal = (
    label: string,
    verb: "Remove" | "Stop",
    question: () => string,
    status: HTMLElement,
  ): HTMLButtonElement => {
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "settings-row danger";
    remove.textContent = verb;
    remove.setAttribute("aria-label", `${verb} ${label}`);
    remove.onclick = async () => {
      const confirmed = await page.confirm({
        title: question(),
        keep: "Keep",
        confirm: verb,
      });
      if (!confirmed) return;
      remove.disabled = true;
      remove.dataset.busy = "";
      try {
        const response = await call("DELETE /api/v1/environments/{label}", {
          params: { label },
        });
        if (!response.ok)
          throw new Error(await detail(response, `${verb} failed`));
        const data = await response.json();
        const agents = data.agents;
        say(
          message,
          data.stopping
            ? ""
            : [
                data.forgotten
                  ? ""
                  : `Removed ${label}. It was not reachable, so it still lists this Recurse.`,
                agents.length === 0
                  ? ""
                  : `${agents.length} ${agents.length === 1 ? "agent" : "agents"} still on ${label}: ${agents.map((id) => page.agent(id)?.title || id).join(", ")}.`,
              ]
                .filter(Boolean)
                .join(" "),
        );
        remove.blur();
        await refresh();
      } catch (error) {
        say(status, (error as Error).message, true);
        remove.disabled = false;
      } finally {
        delete remove.dataset.busy;
      }
    };
    return remove;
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
    if (page.signal.aborted || (!body.isConnected && !first)) return;
    const overlay = document.querySelector("#settings-overlay");
    if (first || overlay?.classList.contains("on")) await refresh();
    if (!page.signal.aborted && body.isConnected)
      setTimeout(() => void tick(false), POLL_MS);
  };
  void tick(true);
}
