// Fields from a plugin's contract use the same controls as the other settings rows.
import { call, PAGE_READ } from "../api.js";
import type { ApiReply } from "../../src/shared/api/index.js";

type Group = ApiReply<"GET /api/v1/settings/{name}">;
async function read(response: Response) {
  if (!response.ok) {
    const error = (await response.json().catch(() => null)) as {
      detail?: string;
    } | null;
    throw new Error(error?.detail || "Couldn't save settings.");
  }
  return response.json() as Promise<Group>;
}
export async function pluginFields(
  root: HTMLElement,
  name: string,
  about: HTMLElement,
) {
  const params = { name };
  const status = document.createElement("small");
  status.setAttribute("role", "status");
  status.textContent = "Loading settings…";
  about.append(status);
  let group: Group;
  try {
    group = await read(
      await call("GET /api/v1/settings/{name}", { params }, PAGE_READ),
    );
  } catch (error) {
    status.textContent = (error as Error).message;
    return;
  }
  if (!root.contains(about)) return;
  if (typeof group.info?.note === "string")
    status.textContent = group.info.note;
  else status.remove();
  const kept = new Map(
    [...root.querySelectorAll<HTMLElement>("[data-setting]")].map((row) => [
      row.dataset.setting!,
      row,
    ]),
  );
  let previous = about.parentElement!;
  for (const [key, field] of Object.entries(group.schema.properties)) {
    const existing = kept.get(key);
    if (existing) {
      previous = existing;
      continue;
    }
    const row = document.createElement("label");
    row.dataset.setting = key;
    row.oninput = () => row.toggleAttribute("data-unsaved", true);
    const title = document.createElement("span");
    title.textContent = String(field.title ?? key);
    if (field.description) {
      const about = document.createElement("small");
      about.textContent = String(field.description);
      title.append(about);
    }
    const message = document.createElement("small");
    message.setAttribute("role", "status");
    const check = !field.secret && field.type === "boolean";
    const options =
      Array.isArray(field.anyOf) &&
      field.anyOf.every((v) => Object.hasOwn(v, "const"))
        ? field.anyOf.map((v) => v.const)
        : field.enum;
    const select = Array.isArray(options) && !field.secret;
    const input = select
      ? document.createElement("select")
      : document.createElement("input");
    const numeric = field.type === "integer" || field.type === "number";
    const json = !check && !numeric && field.type !== "string";
    row.className = check ? "item check" : "item field";
    if (input instanceof HTMLSelectElement) {
      for (const value of options as unknown[])
        input.add(new Option(String(value), JSON.stringify(value)));
    } else if (check) {
      input.type = "checkbox";
      input.className = "switch";
      input.role = "switch";
    } else if (field.secret) {
      input.type = "password";
      input.autocomplete = "new-password";
    } else if (numeric) {
      input.type = "number";
      input.step = field.type === "integer" ? "1" : "any";
    }
    const show = (value: unknown) => {
      row.removeAttribute("data-unsaved");
      if (input instanceof HTMLInputElement && check)
        input.checked = Boolean(value);
      else if (input instanceof HTMLInputElement && field.secret) {
        input.value = "";
        input.placeholder = value ? "Saved. Enter to replace" : "Not set";
      } else
        input.value =
          value === undefined
            ? ""
            : select || json
              ? JSON.stringify(value)
              : String(value);
    };
    show(group.values[key]);
    input.onchange = async () => {
      input.disabled = true;
      message.textContent = "Saving…";
      try {
        const value =
          input instanceof HTMLInputElement && check
            ? input.checked
            : select || json || numeric
              ? JSON.parse(input.value)
              : input.value;
        const result = await read(
          await call("PATCH /api/v1/settings/{name}", {
            params,
            body: { values: { [key]: value } },
          }),
        );
        status.remove();
        group.values[key] = result.values[key];
        show(result.values[key]);
        message.textContent = "Saved";
      } catch (error) {
        message.textContent =
          error instanceof SyntaxError
            ? "Enter a valid JSON value."
            : (error as Error).message;
        if (check || select) show(group.values[key]);
      } finally {
        input.disabled = false;
      }
    };
    row.append(title, input, message);
    previous.after(row);
    previous = row;
  }
}
