// Authentication settings own provider sign-in and credential-store requests.
// Provider actions and usage open in a sub-page on desktop, a sheet on phones.
import { pasteSignInForm } from "../paste-sign-in.js";
import { copyText } from "../tool_details.js";
import type {
  ApiResponse,
  OpenAIStatus,
  ProviderStatus,
} from "../../src/shared/api/index.js";
import { settingsClient, settingsLabel } from "./target.js";
import { settingsDetail, settingsRow } from "./layout.js";
import { subscriptionLogin } from "./subscription-login.js";

function authClient() {
  const detail = settingsLabel();
  const authChanged = () =>
    window.dispatchEvent(new CustomEvent("recurse-auth-changed", { detail }));
  return { call: settingsClient().call, authChanged };
}

function providerStatus(
  body: HTMLElement,
  detail: ProviderStatus | OpenAIStatus,
) {
  body.dispatchEvent(
    new CustomEvent("recurse-provider-status", { bubbles: true, detail }),
  );
}
type AuthStatus = ProviderStatus;
async function errDetail(r: Response, fallback: string): Promise<string> {
  try {
    return ((await r.json()) as { detail?: string }).detail || fallback;
  } catch {
    return fallback;
  }
}
const statuses = new WeakMap<HTMLElement, { text: string; refresh(): void }>();
function providerDetail(body: HTMLElement, name: string): void {
  const state = { text: "", refresh: () => {} };
  const detail = settingsDetail(body, name, () => state.text);
  state.refresh = detail.refresh;
  statuses.set(body, state);
  body.dataset.provider = name.toLowerCase();
  const tile = document.createElement("span");
  tile.className = "provider-tile";
  tile.textContent = name[0]!;
  tile.setAttribute("aria-hidden", "true");
  body.querySelector(".settings-row")!.prepend(tile);
  body.classList.add("auth-detail");
  body.dataset.themeProtected = "provider-sign-in";
}
function markAuth(
  body: HTMLElement,
  on: boolean,
  label?: string,
  type?: string,
): void {
  const state = statuses.get(body);
  if (!state) return;
  state.text = !on
    ? "Not signed in"
    : type === "federation"
      ? "Workload identity · signed in"
      : type === "ambient"
        ? "Signed in"
        : `${type === "api_key" ? "API key" : "Subscription"} · signed in`;
  body.title = label ?? "";
  state.refresh();
}
function markAuthError(body: HTMLElement): void {
  const state = statuses.get(body);
  if (!state) return;
  state.text = "Couldn't check";
  state.refresh();
}

export function buildClaudeSection(body: HTMLElement): void {
  const { call, authChanged } = authClient();
  body.innerHTML = `<div class="federation" hidden>
      <strong>Signed in with workload identity federation</strong>
      <p class="hint">The server environment manages this sign-in. You can’t log out from Settings.</p>
      <p class="hint identity"></p>
    </div>
    <div class="row auth-actions"></div>
    <div class="keypanel" hidden>
      <label class="field">Anthropic API key
        <input type="password" class="key" placeholder="sk-ant-…" autocomplete="off"></label>
      <div class="actions"><button type="button" class="primary savekey">Save key</button></div>
    </div><p class="msg"></p>`;
  const q = <T extends HTMLElement = HTMLElement>(selector: string) =>
    body.querySelector<T>(selector)!;
  const actions = q(".auth-actions");
  const sub = settingsRow("Subscription", "", () => void start());
  sub.classList.add("sub");
  const apikey = settingsRow("API key", "", () => {
    show("", "");
    hidePanels();
    keypanel.hidden = false;
    q(".key").focus();
  });
  apikey.classList.add("apikey");
  const signout = settingsRow("Log out", "", () => void logout());
  signout.classList.add("signout", "danger");
  signout.hidden = true;
  actions.append(sub, apikey, signout);
  const msg = q(".msg");
  const keypanel = q(".keypanel");
  const show = (cls: string, text: string) => {
    msg.className = "msg " + cls;
    msg.textContent = text;
  };
  providerDetail(body, "Claude");
  let updated = false;
  const applyStatus = (state: AuthStatus, changed = true) => {
    if (changed) updated = true;
    const on = !!state?.configured;
    markAuth(body, on, state?.label, state?.type);
    providerStatus(body, state);
    const federated = state.type === "federation";
    q(".federation").hidden = !federated;
    q(".identity").textContent = federated ? (state.label ?? "") : "";
    signout.hidden = !on || state.type === "ambient" || federated;
    if (changed) authChanged();
  };
  const login = subscriptionLogin(body, {
    name: "Claude",
    login: "auth",
    call,
    show,
    applyStatus,
    tokenExample:
      '{"token_type":"Bearer","access_token":"…","refresh_token":"…"}',
  });
  const hidePanels = () => {
    login.hide();
    keypanel.hidden = true;
  };
  call("GET /api/pi/auth")
    .then((r) => r.json())
    .then((state) => {
      if (!updated) applyStatus(state, false);
    })
    .catch(() => {
      if (!updated) markAuthError(body);
    });
  async function start() {
    show("", "");
    hidePanels();
    sub.disabled = true;
    try {
      await login.start();
    } catch {
      show("err", "Couldn't start Claude sign-in. Try again.");
    } finally {
      sub.disabled = false;
    }
  }
  q(".savekey").onclick = async () => {
    const key = q<HTMLInputElement>(".key").value.trim();
    if (!key) {
      show("err", "Enter an API key first.");
      return;
    }
    const save = q<HTMLButtonElement>(".savekey");
    save.disabled = true;
    try {
      const r = await call("POST /api/pi/auth/api-key", { body: { key } });
      if (!r.ok) {
        show("err", await errDetail(r, "Couldn't save the API key."));
        return;
      }
      applyStatus(await r.json());
      keypanel.hidden = true;
      q<HTMLInputElement>(".key").value = "";
      show("ok", "API key saved.");
    } catch {
      show("err", "Network error. Try again.");
    } finally {
      save.disabled = false;
    }
  };
  async function logout() {
    signout.disabled = true;
    try {
      const r = await call("POST /api/pi/auth/logout");
      if (r.ok) {
        const status = await r.json();
        applyStatus(status);
        hidePanels();
        show("", status.type === "federation" ? "" : "Logged out.");
      } else show("err", await errDetail(r, "Couldn't log out."));
    } catch {
      show("err", "Network error. Try again.");
    } finally {
      signout.disabled = false;
    }
  }
}

export function buildOpenAISection(body: HTMLElement): void {
  const { call, authChanged } = authClient();
  body.innerHTML = `
    <section class="openai-subscription">
      <h3>ChatGPT subscription</h3>
      <p class="hint credential-status" role="status"></p>
      <div class="row credential-actions">
        <button type="button" class="secondary signin" disabled>Sign in</button>
        <button type="button" class="ghost remove-sub" hidden>Remove subscription</button>
      </div>
      <p class="msg" role="status"></p>
      <dialog class="settings-sheet disconnect-codex" aria-labelledby="codex-disconnect-title">
        <form method="dialog">
          <header class="settings-sheet-head"><h2 id="codex-disconnect-title">Disconnect Codex from Recurse?</h2></header>
          <div class="settings-detail-content">
            <p>You’ll stay signed in to Codex CLI. To use your subscription in Recurse again, sign in with ChatGPT here.</p>
            <div class="dialog-buttons">
              <button class="btn" value="cancel" autofocus>Cancel</button>
              <button class="btn" value="disconnect">Disconnect Codex</button>
            </div>
          </div>
        </form>
      </dialog>
    </section>
    <section class="openai-api-key">
      <h3>API key</h3>
      <p class="hint credential-status" role="status"></p>
      <div class="row credential-actions">
        <button type="button" class="secondary editkey" disabled>Add API key</button>
        <button type="button" class="ghost remove-key" hidden>Remove API key</button>
      </div>
      <div class="keypanel" hidden>
        <p class="hint">Uses OpenAI API billing, not your ChatGPT subscription.</p>
        <label class="field">OpenAI API key
          <input type="password" class="key" placeholder="sk-…" autocomplete="off"></label>
        <div class="actions"><button type="button" class="primary savekey">Save key</button></div>
      </div>
      <p class="msg" role="status"></p>
    </section>`;
  const q = <T extends HTMLElement = HTMLElement>(selector: string) =>
    body.querySelector<T>(selector)!;
  const sub = q(".openai-subscription");
  const keyPanel = q(".keypanel");
  const input = q<HTMLInputElement>(".key");
  const signin = q<HTMLButtonElement>(".signin");
  const edit = q<HTMLButtonElement>(".editkey");
  const removeSub = q<HTMLButtonElement>(".remove-sub");
  const disconnect = q<HTMLDialogElement>(".disconnect-codex");
  const removeKey = q<HTMLButtonElement>(".remove-key");
  const save = q<HTMLButtonElement>(".savekey");
  const message = (msg: HTMLElement) => (cls: string, text: string) => {
    msg.className = `msg ${cls}`;
    msg.textContent = text;
  };
  const showSub = message(q(".openai-subscription > .msg"));
  const showKey = message(q(".openai-api-key > .msg"));
  providerDetail(body, "OpenAI");
  const status = statuses.get(body)!;
  let usingCodexCli = false;
  const applyStatus = (state: OpenAIStatus, changed = true) => {
    const { subscription, api_key: key } = state;
    usingCodexCli = subscription === "codex_cli";
    q(".openai-subscription .credential-status").textContent =
      subscription === "signed_in"
        ? "Signed in"
        : usingCodexCli
          ? "Signed in through Codex CLI"
          : "Not signed in";
    q(".openai-api-key .credential-status").textContent =
      key === "saved" ? "Saved" : key ? "Provided by the server" : "Not saved";
    removeSub.hidden = !subscription;
    removeSub.textContent = usingCodexCli
      ? "Disconnect Codex"
      : "Remove subscription";
    removeKey.hidden = key !== "saved";
    signin.textContent =
      subscription === "signed_in" ? "Sign in again" : "Sign in";
    edit.textContent = key === "saved" ? "Replace API key" : "Add API key";
    status.text =
      subscription && key
        ? "Subscription + API key"
        : subscription
          ? "Subscription · signed in"
          : key
            ? "API key · available"
            : "Not signed in";
    status.refresh();
    providerStatus(sub, state);
    if (changed) authChanged();
  };
  const setBusy = (busy: boolean) => {
    for (const button of [signin, edit, removeSub, removeKey, save])
      button.disabled = busy;
  };
  const login = subscriptionLogin(sub, {
    name: "ChatGPT",
    login: "codex-auth",
    call,
    applyStatus,
    show: showSub,
    setBusy,
    tokenExample: '{"access_token":"…","refresh_token":"…","expires_in":…}',
  });
  call("GET /api/pi/codex-auth")
    .then((r) => {
      if (!r.ok) throw new Error();
      return r.json();
    })
    .then((state) => applyStatus(state, false))
    .catch(() => {
      markAuthError(body);
      for (const state of body.querySelectorAll(".credential-status"))
        state.textContent = "Couldn't check";
    })
    .finally(() => setBusy(false));

  signin.onclick = async () => {
    showSub("", "");
    keyPanel.hidden = true;
    setBusy(true);
    try {
      await login.start();
    } catch {
      showSub("err", "Couldn't start ChatGPT sign-in. Try again.");
    } finally {
      setBusy(false);
    }
  };
  edit.onclick = () => {
    login.hide();
    showKey("", "");
    keyPanel.hidden = false;
    input.focus();
  };
  const change = async (
    send: () => Promise<
      ApiResponse<`POST /api/pi/codex-auth/${"logout" | "api-key" | "api-key/remove"}`>
    >,
    fallback: string,
    show: ReturnType<typeof message>,
    done: () => void,
  ) => {
    setBusy(true);
    sub.inert = true;
    show("", "");
    try {
      const response = await send();
      if (!response.ok) return show("err", await errDetail(response, fallback));
      applyStatus(await response.json());
    } catch {
      return show("err", "Network error. Try again.");
    } finally {
      sub.inert = false;
      setBusy(false);
    }
    done();
  };
  const closeKeyPanel = () => {
    input.value = "";
    keyPanel.hidden = true;
    edit.focus();
  };
  save.onclick = () => {
    const key = input.value.trim();
    if (!key) return showKey("err", "Enter an API key first.");
    void change(
      () => call("POST /api/pi/codex-auth/api-key", { body: { key } }),
      "Couldn't save the API key.",
      showKey,
      closeKeyPanel,
    );
  };
  removeKey.onclick = () =>
    void change(
      () => call("POST /api/pi/codex-auth/api-key/remove"),
      "Couldn't remove the API key.",
      showKey,
      closeKeyPanel,
    );
  const logout = () =>
    void change(
      () => call("POST /api/pi/codex-auth/logout"),
      usingCodexCli
        ? "Couldn't disconnect Codex."
        : "Couldn't remove the subscription sign-in.",
      showSub,
      () => {
        login.hide();
        signin.focus();
      },
    );
  removeSub.onclick = () => {
    if (!usingCodexCli) return logout();
    removeSub.focus({ preventScroll: true });
    disconnect.returnValue = "cancel";
    disconnect.showModal();
  };
  disconnect.onclose = () => {
    if (disconnect.returnValue === "disconnect") logout();
  };
}

const deviceForm = `    <div class="device" hidden>
      <p class="hint">Open the Meta page and enter the code below. Then wait —
        this page checks with Meta every few seconds until you approve.</p>
      <p><a class="link" target="_blank" rel="noopener">Open Meta to authorize →</a></p>
      <div class="field"><label>Code to enter on the Meta page</label>
        <div class="row"><code class="usercode"></code>
        <button type="button" class="secondary copycode">Copy code</button></div></div>
      <p class="hint polling">Waiting for approval…</p>
    </div>
`;
// Muse subscription stays hidden until its login flow is verified end-to-end.
export const SHOW_MUSE_SUBSCRIPTION = false;
// One method: a Muse subscription via Meta device sign-in. Sign in shows
// the Meta URL and a code to enter there, then polls until Meta approves
// and mints the subscription key. This is separate billing from the Meta
// pay-as-you-go API key; saving one never touches the other.
export function buildMuseSubscriptionSection(body: HTMLElement): void {
  const { call, authChanged } = authClient();
  body.innerHTML = `
    <div class="row"><span class="authbtns">
        <button type="button" class="primary signin">Sign in</button>
      </span>
      <button type="button" class="ghost signout" hidden>Log out</button></div>
    ${deviceForm}
    <p class="msg"></p>`;
  const q = <T extends HTMLElement = HTMLElement>(s: string): T =>
    body.querySelector<T>(s)!;
  const msg = q(".msg");
  providerDetail(body, "Muse");
  const device = q(".device");
  const link = q<HTMLAnchorElement>(".link");
  const signin = q<HTMLButtonElement>(".signin");
  const signout = q<HTMLButtonElement>(".signout");
  let timer: ReturnType<typeof setTimeout> | null = null;
  let deadline = 0;
  const stopPolling = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const show = (cls: string, text: string) => {
    msg.className = "msg " + cls;
    msg.textContent = text;
  };
  const applyStatus = (s: AuthStatus, changed = true) => {
    const on = !!(s && s.configured);
    markAuth(body, on, s?.label);
    signout.hidden = !on;
    if (changed) authChanged();
  };
  const refresh = () =>
    call("GET /api/pi/muse-auth")
      .then((r) => r.json())
      .then((state) => applyStatus(state, false))
      .catch(() => markAuthError(body));
  refresh();

  const poll = async () => {
    timer = null;
    if (!body.isConnected) return;
    if (deadline && Date.now() > deadline) {
      device.hidden = true;
      signin.disabled = false;
      show("err", "The code expired. Start over with Sign in.");
      return;
    }
    try {
      const r = await call("POST /api/pi/muse-auth/poll");
      if (!r.ok) {
        const detail = await errDetail(r, "Sign-in failed.");
        device.hidden = true;
        signin.disabled = false;
        show("err", detail);
        return;
      }
      const j = (await r.json()) as unknown as AuthStatus & {
        status?: string;
        interval?: number;
        expires_in?: number;
      };
      if (j && j.configured) {
        stopPolling();
        device.hidden = true;
        signin.disabled = false;
        q(".usercode").textContent = "";
        applyStatus(j);
        show("ok", "Signed in with your Muse subscription.");
        return;
      }
      const wait = Math.min(Math.max(j.interval ?? 5, 1), 30);
      q(".polling").textContent = "Waiting for approval…";
      timer = setTimeout(poll, wait * 1000);
    } catch {
      device.hidden = true;
      signin.disabled = false;
      show("err", "Network error. Try again.");
    }
  };

  signin.addEventListener("click", async () => {
    show("", "");
    stopPolling();
    signin.disabled = true;
    try {
      const r = await call("POST /api/pi/muse-auth/start");
      if (!r.ok) throw new Error();
      const j = (await r.json()) as unknown as {
        url: string;
        user_code: string;
        interval?: number;
        expires_in?: number;
      };
      if (!body.isConnected) return;
      link.href = j.url;
      q(".usercode").textContent = j.user_code;
      device.hidden = false;
      window.open(j.url, "_blank", "noopener");
      deadline = Date.now() + (j.expires_in ?? 600) * 1000;
      const wait = Math.min(Math.max(j.interval ?? 5, 1), 30);
      timer = setTimeout(poll, wait * 1000);
    } catch {
      signin.disabled = false;
      show("err", "Couldn't start Muse sign-in. Try again.");
    }
  });

  q(".copycode").addEventListener("click", async () => {
    if (await copyText(q(".usercode").textContent!))
      show("ok", "Code copied. Enter it on the Meta page.");
    else show("err", "Couldn't copy — select the code and copy it manually.");
  });

  signout.addEventListener("click", async () => {
    signout.disabled = true;
    try {
      const r = await call("POST /api/pi/muse-auth/logout");
      if (r.ok) {
        stopPolling();
        applyStatus(await r.json());
        device.hidden = true;
        signin.disabled = false;
        q(".usercode").textContent = "";
        show("", "Logged out.");
      }
    } catch {
      show("err", "Network error. Try again.");
    } finally {
      signout.disabled = false;
    }
  });
}
export function buildProviderApiKeySection(
  body: HTMLElement,
  provider: "Gemini" | "OpenRouter",
): void {
  const { call, authChanged } = authClient();
  const auth = provider === "Gemini" ? "gemini-auth" : "openrouter-auth";
  body.innerHTML = `
    <div class="row auth-actions"><button type="button" class="settings-row apikey">API key</button>
      <button type="button" class="settings-row danger signout" hidden>Log out</button></div>
    <div class="keypanel" hidden><label class="field">${provider} API key
      <input type="password" class="key" ${provider === "OpenRouter" ? 'placeholder="sk-or-…"' : ""} autocomplete="off"></label>
      ${provider === "Gemini" ? '<a class="btn quiet" href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer">Get an API key in Google AI Studio</a>' : ""}
      <div class="actions"><button type="button" class="primary savekey">Save key</button></div></div>
    <p class="msg"></p>`;
  const q = <T extends HTMLElement = HTMLElement>(s: string): T =>
    body.querySelector<T>(s)!;
  const msg = q(".msg"),
    key = q<HTMLInputElement>(".key");
  const save = q<HTMLButtonElement>(".savekey"),
    signout = q<HTMLButtonElement>(".signout");
  const show = (cls: string, text: string) => {
    msg.className = "msg " + cls;
    msg.textContent = text;
  };
  providerDetail(body, provider);
  q(".apikey").onclick = () => {
    q(".keypanel").hidden = false;
    key.focus();
  };
  const applyStatus = (s: AuthStatus, changed = true) => {
    const on = !!(s && s.configured);
    markAuth(body, on, s?.label, "api_key");
    signout.hidden = !on;
    if (changed) authChanged();
  };
  call(`GET /api/pi/${auth}`)
    .then((r) => {
      if (!r.ok) throw new Error("Couldn't load sign-in status.");
      return r.json();
    })
    .then((state) => applyStatus(state, false))
    .catch(() => markAuthError(body));
  save.addEventListener("click", async () => {
    const value = key.value.trim();
    if (!value) {
      show("err", "Enter an API key first.");
      return;
    }
    save.disabled = true;
    try {
      const r = await call(`POST /api/pi/${auth}/api-key`, {
        body: { key: value },
      });
      if (!r.ok) {
        show("err", await errDetail(r, "Couldn't save the API key."));
        return;
      }
      applyStatus(await r.json());
      key.value = "";
      q(".keypanel").hidden = true;
      show("ok", `${provider} API key saved.`);
    } catch {
      show("err", "Network error. Try again.");
    } finally {
      save.disabled = false;
    }
  });
  signout.addEventListener("click", async () => {
    signout.disabled = true;
    try {
      const r = await call(`POST /api/pi/${auth}/logout`);
      if (r.ok) {
        applyStatus(await r.json());
        show("", "Logged out.");
      }
    } catch {
      show("err", "Network error. Try again.");
    } finally {
      signout.disabled = false;
    }
  });
}
function providerLink(
  editor: HTMLElement,
  name: string,
  plugin: string,
  configured: boolean,
  signedIn: boolean,
  refresh: () => void,
  { call, authChanged }: ReturnType<typeof authClient>,
) {
  const params = { name: "custom:" + name };
  const endpoint = "POST /api/v1/providers/{name}/sign-in";
  editor.classList.add("auth-detail");
  editor.innerHTML = `
    <div class="row">
      <button type="button" class="primary signin">Sign in</button>
      <button type="button" class="secondary cancel" hidden>Cancel</button>
    </div>
    <div class="oauth" hidden></div>
    ${deviceForm}
    <p class="msg" role="status"></p>`;
  const step = editor.querySelector<HTMLElement>(".oauth")!;
  const device = editor.querySelector<HTMLElement>(".device")!;
  const start = editor.querySelector<HTMLButtonElement>(".signin")!;
  const cancel = editor.querySelector<HTMLButtonElement>(".cancel")!;
  const msg = editor.querySelector(".msg")!;
  const logout = settingsRow("Log out", "", () => void end(true));
  logout.classList.add("danger");
  editor.append(logout);
  const detail = settingsDetail(editor, name, () =>
    signedIn ? "Signed in" : configured ? "Key saved" : "Not signed in",
  );
  const sheet = start.closest("dialog")!;
  let work: AbortController | undefined;
  let attempt: string | undefined;
  function reset() {
    work?.abort();
    work = undefined;
    attempt = undefined;
    step.replaceChildren();
    step.hidden = device.hidden = cancel.hidden = true;
    start.hidden = signedIn;
    start.disabled = logout.disabled = false;
    logout.hidden = !signedIn;
    device.querySelector("code")!.textContent = "";
    detail.refresh();
  }
  async function end(signOut = false) {
    const id = attempt;
    reset();
    msg.textContent = "";
    if (!signOut && !id) return;
    start.disabled = logout.disabled = true;
    try {
      const response = signOut
        ? await call("DELETE /api/v1/providers/{name}/sign-in", {
            params,
            query: { plugin },
          })
        : await call(endpoint, {
            params,
            query: { plugin },
            body: { cancel: id },
          });
      if (response.status === 409 || response.status === 404) {
        detail.close();
        refresh();
        return;
      }
      if (!response.ok) throw new Error();
      if (signOut) {
        const result = await response.json();
        configured = "signed_in" in result && result.signed_in;
        signedIn = false;
        authChanged();
      }
    } catch {
      msg.textContent = signOut
        ? "Couldn’t log out. Try again."
        : "Couldn’t cancel. Try again.";
    } finally {
      reset();
    }
  }
  async function submit(body: { code?: string; poll?: true }) {
    const { signal } = (work ??= new AbortController());
    cancel.hidden = false;
    start.hidden = true;
    const finish = step.querySelector("button");
    if (finish) finish.disabled = true;
    msg.textContent = body.poll ? "" : "Signing in…";
    try {
      const response = await call(
        endpoint,
        { params, query: { plugin, attempt }, body, init: { signal } },
        { timeoutMs: 0 },
      );
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (signal.aborted) return;
      if ("url" in result) {
        if (
          !result.attempt ||
          !["https:", "http:"].includes(new URL(result.url).protocol)
        )
          throw new Error();
        attempt = result.attempt;
        msg.textContent = "";
        if (result.user_code) {
          device.querySelector(".hint")!.textContent =
            `Open the ${name} page and enter the code below. Then wait for approval.`;
          const link = device.querySelector("a")!;
          link.href = result.url;
          link.textContent = `Open ${name} to authorize →`;
          device.querySelector("label")!.textContent =
            `Code to enter on the ${name} page`;
          device.querySelector("code")!.textContent = result.user_code;
          device.hidden = false;
          await submit({ poll: true });
          return;
        }
        step.replaceChildren(
          pasteSignInForm({
            name,
            url: result.url,
            redirectUrl: "",
            onSubmit: (code) => void submit({ code }),
          }),
        );
        step.hidden = false;
        step.querySelector("a")!.focus();
        return;
      }
      if (!("signed_in" in result) || !result.signed_in) throw new Error();
      signedIn = true;
      reset();
      authChanged();
      msg.textContent = "Signed in.";
    } catch {
      if (signal.aborted) return;
      await end();
      msg.textContent = "Couldn’t sign in. Try again.";
    }
  }
  device.querySelector<HTMLButtonElement>(".copycode")!.onclick = async () => {
    msg.textContent = (await copyText(
      device.querySelector("code")!.textContent!,
    ))
      ? `Code copied. Enter it on the ${name} page.`
      : "Couldn't copy — select the code and copy it manually.";
  };
  start.onclick = () => void submit({});
  cancel.onclick = () => void end();
  sheet.addEventListener("close", () => {
    if (work && !sheet.open) void end();
  });
  reset();
}

/** Custom endpoint keys; the section stays hidden while none is configured. */
export function buildCustomKeysSection(body: HTMLElement): void {
  body.dataset.themeProtected = "provider-sign-in";
  const { call, authChanged } = authClient();
  body.innerHTML =
    '<div class="sec-head"><h3>Custom model keys</h3></div><div class="customkeys group" aria-busy="true"></div><p class="msg err"></p>';
  const list = body.querySelector<HTMLElement>(".customkeys")!;
  body.hidden = true;
  type Status = Record<
    string,
    {
      configured?: boolean;
      link?: boolean;
      plugin?: string;
      signed_in?: boolean;
    }
  >;
  const render = (state: Status) => {
    const refreshers: (() => void)[] = [];
    list.replaceChildren();
    const names = Object.keys(state);
    body.hidden = !names.length;
    body.querySelector("h3")!.textContent = names.some(
      (name) => state[name]?.link,
    )
      ? "Custom providers"
      : "Custom model keys";
    for (const name of names) {
      const editor = document.createElement("div");
      const plugin = state[name]?.plugin ?? "";
      if (state[name]?.link && plugin) {
        list.append(editor);
        providerLink(
          editor,
          name,
          plugin,
          !!state[name]?.configured,
          !!state[name]?.signed_in,
          reload,
          { call, authChanged },
        );
        continue;
      }
      editor.innerHTML = `<label class="field">API key
        <input type="password" autocomplete="off"></label>
        <div class="actions"><button type="button" class="primary">Save key</button></div>
        <p class="msg"></p>`;
      const input = editor.querySelector("input")!;
      input.setAttribute("aria-label", `API key for ${name}`);
      const save = editor.querySelector("button")!;
      const msg = editor.querySelector<HTMLElement>(".msg")!;
      const show = (cls: string, text: string) => {
        msg.className = "msg " + cls;
        msg.textContent = text;
      };
      const signout = settingsRow("Log out", "", () => void logout());
      signout.classList.add("danger");
      editor.append(signout);
      list.append(editor);
      const detail = settingsDetail(editor, name, () =>
        state[name]?.configured ? "Key saved" : "No key saved",
      );
      const refresh = () => {
        const on = !!state[name]?.configured;
        input.placeholder = on
          ? "Key saved — paste a new one to replace"
          : "Paste API key";
        signout.hidden = !on;
        detail.refresh();
      };
      refreshers.push(refresh);
      refresh();
      save.onclick = async () => {
        const key = input.value.trim();
        if (!key) {
          show("err", `Enter an API key for ${name} first.`);
          return;
        }
        save.disabled = true;
        try {
          const r = await call(
            "POST /api/pi/custom-provider-auth/{name}/api-key",
            { params: { name }, query: { plugin }, body: { key } },
          );
          if (r.status === 409 || r.status === 404) {
            detail.close();
            reload();
            return;
          }
          if (!r.ok) {
            show("err", await errDetail(r, "Couldn't save the API key."));
            return;
          }
          Object.assign(state, await r.json());
          input.value = "";
          for (const refresh of refreshers) refresh();
          show("ok", `API key saved for ${name}.`);
          authChanged();
        } catch {
          show("err", "Network error. Try again.");
        } finally {
          save.disabled = false;
        }
      };
      async function logout() {
        signout.disabled = true;
        try {
          const r = await call(
            "POST /api/pi/custom-provider-auth/{name}/logout",
            { params: { name }, query: { plugin } },
          );
          if (r.status === 409 || r.status === 404) {
            detail.close();
            reload();
            return;
          }
          if (!r.ok) {
            show("err", await errDetail(r, "Couldn't log out."));
            return;
          }
          Object.assign(state, await r.json());
          for (const refresh of refreshers) refresh();
          show(
            "",
            state[name]?.configured
              ? `${name} still has a key from the server environment.`
              : `Logged out of ${name}.`,
          );
          authChanged();
        } catch {
          show("err", "Network error. Try again.");
        } finally {
          signout.disabled = false;
        }
      }
    }
    list.setAttribute("aria-busy", "false");
  };
  function reload() {
    void call("GET /api/pi/custom-provider-auth")
      .then((r) => {
        if (!r.ok) throw new Error("Couldn't load custom model keys.");
        return r.json();
      })
      .then(render)
      .catch(() => {
        body.hidden = false;
        body.querySelector(".msg")!.textContent =
          "Couldn't load custom model keys.";
        list.setAttribute("aria-busy", "false");
      });
  }
  reload();
}
