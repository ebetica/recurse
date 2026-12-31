// A loaded plugin keeps the same settings object across saves. Only its server sees secrets.
import { join } from "node:path";
import type { TObject, TSchema } from "typebox";
import { Value } from "typebox/value";
import { atomicJson } from "../../../utils";
import { withFileLock } from "../../../plugin_files";
import { settingsView } from "../../../shared/settings_view";

type Fields = Record<string, unknown>;
function checkNested(value: unknown, path: string) {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (key === "properties" || key === "patternProperties") {
      for (const [name, field] of Object.entries(child ?? {}))
        checkNested(field, `${path}.${name}`);
      continue;
    }
    if (key === "default" || key === "const" || key === "examples") continue;
    if (key === "secret" && child === true)
      throw new Error(
        `Setting ${path} is nested. Mark only a top-level setting as secret.`,
      );
    checkNested(child, `${path}.${key}`);
  }
}

export async function loadSettings(
  name: string,
  title: string,
  declaration: string,
  dataDir: string,
  changed: () => void,
  knownSecrets: Set<string>,
  signal: AbortSignal,
) {
  const schema = JSON.parse(declaration) as TObject<
    Record<string, TSchema & { default?: unknown; secret?: boolean }>
  > & { title?: string };
  if (schema?.type !== "object" || !schema.properties)
    throw new Error("Export settings as a Type.Object in contract.ts.");
  schema.title ??= title;
  const notes: string[] = [];
  async function load(file: string): Promise<Fields> {
    try {
      const stored = await Bun.file(join(dataDir, file)).json();
      if (!stored || typeof stored !== "object" || Array.isArray(stored))
        throw new Error("Expected a settings object.");
      return Object.assign(Object.create(null), stored);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        notes.push(
          `Couldn't read ${file}. Using defaults until you save new settings.`,
        );
      return {};
    }
  }
  let saved: Fields;
  const values: Fields = Object.create(null);
  for (const [key, field] of Object.entries(schema.properties)) {
    const { secret: _secret, ...rest } = field;
    checkNested(rest, key);
    if (field.default !== undefined && !Value.Check(field, field.default))
      throw new Error(`Invalid default for setting ${key}.`);
  }
  const path = join(dataDir, "settings.json");
  async function refresh(fields?: Fields) {
    notes.length = 0;
    const ordinary = await load("settings.json");
    const secrets = await load("secrets.json");
    if (fields) {
      let plain = false,
        hidden = false;
      for (const [key, value] of Object.entries(fields)) {
        const secret = schema.properties[key]!.secret;
        plain ||= !secret || Object.hasOwn(ordinary, key);
        hidden ||= !!secret || Object.hasOwn(secrets, key);
        delete ordinary[key];
        delete secrets[key];
        (secret ? secrets : ordinary)[key] = value;
      }
      if (hidden) await atomicJson(join(dataDir, "secrets.json"), secrets);
      if (plain) await atomicJson(path, ordinary);
      notes.length = 0;
    }
    saved = Object.create(null);
    const invalid: string[] = [];
    for (const [key, field] of Object.entries(schema.properties)) {
      const stored = field.secret ? secrets : ordinary;
      if (Object.hasOwn(stored, key)) {
        if (Value.Check(field, stored[key])) saved[key] = stored[key];
        else invalid.push(key);
      }
      const value = Object.hasOwn(saved, key) ? saved[key] : field.default;
      if (value === undefined) delete values[key];
      else values[key] = value;
    }
    const collect = (value: unknown) => {
      if (value != null && typeof value === "object")
        Object.values(value).forEach(collect);
      else if (typeof value === "string" && value.length >= 8)
        knownSecrets.add(value);
    };
    for (const [key, field] of Object.entries(schema.properties))
      if (field.secret) collect(values[key]);
    if (invalid.length)
      notes.push(
        `These saved settings no longer fit this plugin: ${invalid.join(", ")}. Using defaults until you save new settings.`,
      );
  }
  await refresh();
  return {
    name,
    schema,
    values,
    get page() {
      return settingsView(schema, saved).values;
    },
    read: async () => ({
      values: saved,
      info: notes.length ? { note: notes.join(" ") } : undefined,
    }),
    activate: (swap: () => void) =>
      withFileLock(path, async () => {
        await refresh();
        swap();
      }),
    save: (fields: Fields) =>
      withFileLock(path, async () => {
        signal.throwIfAborted();
        await refresh(fields);
        changed();
      }),
  };
}
