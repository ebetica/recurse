// The "Your name" page: a guest who can send messages must answer it before the
// app opens; the owner opens it from Settings. The name is kept only in a cookie.
import type { OwnerAuth } from "../auth";
import { htmlEscape } from "../shared/html_escape";
import { cleanPersonName, PERSON_NAME_MAX } from "../shared/person_name";
import { parseUrlencoded } from "./login";
import { guestOf, PERSON_COOKIE, personOf } from "./request";
import { htmlResponse, isOwner } from "./request_auth";
import type { Presence } from "./presence";
import type { Exchange, Router } from "./router";

const COOKIE_SECONDS = 400 * 86400;
const NO_STORE = { "cache-control": "no-store" };
const RETURN_TO = /^(?:[?#][\x21-\x7e]{0,4095})?$/;

// Readable by the page and never Secure: it is a label, and must also be kept over plain HTTP.
function personCookie(name: string | null): string {
  const value = name === null ? '""' : encodeURIComponent(name);
  return `${PERSON_COOKIE}=${value}; Max-Age=${name === null ? 0 : COOKIE_SECONDS}; Path=/; SameSite=lax`;
}

function redirect(location: string, cookie?: string): Response {
  return new Response(null, {
    status: 303,
    headers: {
      ...NO_STORE,
      location,
      "content-length": "0",
      ...(cookie ? { "set-cookie": cookie } : {}),
    },
  });
}

// Marks the return address, so a browser that refuses the cookie still gets in.
const answered = (to: string) =>
  `/?named=1${to.startsWith("?") ? `&${to.slice(1)}` : to}`;

/** Takes the mark out of the address before the app starts. */
export const dropAnswered = (ex: Exchange) =>
  ex.url.searchParams.has("named")
    ? `<script>history.replaceState(history.state, "", location.href.replace("?named=1&", "?").replace("?named=1", ""))</script>`
    : "";

/** Sends a guest who can message but has no name to the page that asks; the Side pane's frame never does. */
export function askForName(ex: Exchange): Response | null {
  if (
    personOf(ex) !== null ||
    !guestOf(ex)?.link.can_message ||
    ex.url.searchParams.has("named") ||
    ex.url.searchParams.get("embed") === "1" ||
    !ex.request.headers.get("accept")?.includes("text/html")
  )
    return null;
  return redirect(`/name${ex.url.search}`);
}

function form(
  app: string,
  value: string,
  named: boolean,
  optional: boolean,
  to = "",
  error = "",
  others: string[] = [],
): string {
  return `<form method="post" action="/name">
  <div class="dot"></div><h1>${app}</h1>
  <label>Your name<input name="name" value="${htmlEscape(value)}" autofocus required maxlength="${PERSON_NAME_MAX}" autocomplete="nickname" spellcheck="false" aria-describedby="name-hint name-error"${error ? ' aria-invalid="true"' : ""}></label>
  <p class="hint" id="name-hint">Shown with your messages and comments.</p>
  <p class="err" id="name-error" role="alert">${htmlEscape(error)}</p>
  <input type="hidden" name="to" value="${htmlEscape(to)}">
  <button name="action" value="save">${optional ? "Save" : "Continue"}</button>
  ${optional ? `<button class="plain" name="action" value="cancel" formnovalidate>Cancel</button>` : ""}
  ${named ? `<button class="plain" name="action" value="forget" formnovalidate>Forget this browser</button>` : ""}
  ${
    others.length
      ? `<fieldset><legend>I'm already here as…</legend>${others
          .map(
            (name) =>
              `<button class="plain" name="as" value="${htmlEscape(name)}" formnovalidate>${htmlEscape(name)}</button>`,
          )
          .join("")}</fieldset>`
      : ""
  }
</form>
<script>
  document.querySelector("input[name=to]").value ||= location.search + location.hash;
</script>`;
}

export function registerPersonRoutes(
  router: Router,
  owner: OwnerAuth,
  presence: Pick<Presence, "recentNames">,
): void {
  const others = (ex: Exchange) =>
    isOwner(ex) && personOf(ex) === null ? presence.recentNames() : [];
  router.get("/name", async (ex) => {
    const login = guestOf(ex)?.login ?? ex.state.ownerLogin;
    const suggested =
      typeof login === "string" ? [...login].slice(0, PERSON_NAME_MAX) : [];
    const name = personOf(ex);
    return htmlResponse(
      await owner.formPage((app) =>
        form(
          app,
          name ?? suggested.join(""),
          name !== null,
          name !== null || isOwner(ex),
          "",
          "",
          others(ex),
        ),
      ),
      200,
      NO_STORE,
    );
  });

  router.post("/name", async (ex) => {
    const fields = parseUrlencoded(
      new Uint8Array(await ex.request.arrayBuffer()),
    );
    const asked = fields.get("to") ?? "";
    const to = RETURN_TO.test(asked) ? asked : "";
    const action = fields.get("action");
    if (action === "cancel") return redirect(`/${to}`);
    if (action === "forget") return redirect(`/name${to}`, personCookie(null));
    const typed = fields.get("as") ?? fields.get("name") ?? "";
    const name = cleanPersonName(typed);
    if (name === null)
      return htmlResponse(
        await owner.formPage((app) =>
          form(
            app,
            typed.slice(0, 200),
            personOf(ex) !== null,
            personOf(ex) !== null || isOwner(ex),
            to,
            `Use 1 to ${PERSON_NAME_MAX} characters, without [ ] < or >.`,
            others(ex),
          ),
        ),
        422,
        NO_STORE,
      );
    return redirect(answered(to), personCookie(name));
  });
}
