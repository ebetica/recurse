// Declarations for the instance's settings. Page-only metadata lives in info,
// separate from the fields a caller can change.
import { Type, type Static, type TObject, type TProperties } from "typebox";
import {
  brandingFile,
  brandIcon,
  brandResponse,
  readBrand,
  writeBrand,
} from "../../branding";
import {
  AGENT_HISTORY_RETENTION_DAYS,
  DEFAULT_MAXIMUM_CONTEXT_WINDOW,
  MINIMUM_CONTEXT_WINDOW,
  MAXIMUM_CONTEXT_WINDOW,
  type Config,
} from "../../config";
import { checkLimits, validSet, type PermissionSet } from "../../permissions";
import type { PushNotifications } from "../../push_notifications";
import type { ApiKey } from "../../shared/api";
import {
  DEFAULT_EFFORT_LEVEL,
  EFFORT_MIN_LEVEL,
  EFFORT_MAX_LEVEL,
} from "../../shared/effort_levels";
import { SidebarScriptError, type SidebarScript } from "../../sidebar_script";
import {
  readThemeSettings,
  themeDefaults,
  writeThemeSettings,
} from "../../themes";
import { callerAgent } from "../request";
import { HttpError, type Router, type Exchange } from "../router";
import { accountHandlers } from "./account_handlers";

export interface SettingsDeps {
  config: Config;
  sidebar: SidebarScript;
  notifications: PushNotifications;
  mutate<T>(work: () => Promise<T>): Promise<T>;
}

type Fields = Record<string, unknown>;
export interface SettingGroup {
  schema: TObject;
  read(): Promise<{ values: Fields; info?: Fields }>;
  save(fields: Fields): Promise<unknown>;
}
function group<P extends TProperties>(
  title: string,
  description: string,
  properties: P,
  read: SettingGroup["read"],
  save: (fields: Partial<Static<TObject<P>>>) => Promise<unknown>,
): SettingGroup {
  return {
    schema: Type.Object(properties, {
      title,
      description,
      additionalProperties: false,
    }),
    read,
    save: (fields) => save(fields as Partial<Static<TObject<P>>>),
  };
}
const text = Type.String();
const nullable = (title: string, description: string) =>
  Type.Union([text, Type.Null()], { title, description, default: null });
const level = Type.Integer({
  title: "Default effort level",
  minimum: EFFORT_MIN_LEVEL,
  maximum: EFFORT_MAX_LEVEL,
  default: DEFAULT_EFFORT_LEVEL,
});
const palette = Type.Object(
  {
    name: text,
    background: text,
    foreground: text,
    palette: Type.Array(text),
    css: Type.Optional(text),
  },
  { additionalProperties: false },
);
const model = Type.Object(
  { model: text, reasoning: text },
  { additionalProperties: false },
);
const enabled = (initial: boolean) =>
  Type.Boolean({ title: "Enabled", default: initial });

export const reservedSettings = [
  "theme",
  "branding",
  "sidebar",
  "effort-levels",
  "permissions",
  "default-efforts",
  "safety-review-model",
  "prompt-cache-warming",
  "idle-compaction",
  "maximum-context-window",
  "deleted-agent-history",
  "notifications",
  "hooks",
] as const;
export function coreSettings(
  router: Router,
  { config, sidebar, notifications, mutate }: SettingsDeps,
  ex: Exchange,
  agent?: string,
): Record<(typeof reservedSettings)[number], SettingGroup> {
  const { read, twin } = accountHandlers(router);
  type Page = Extract<ApiKey, `POST /api/settings/${string}`>;
  const post = (key: Page, fields: Fields) =>
    twin(
      {
        ...ex,
        request: new Request(ex.request.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ex.request.headers.get("origin") ?? "",
          },
          body: JSON.stringify(fields),
        }),
      },
      key,
    );
  const themePath = config.paths.THEMES_FILE;
  const brandPath = brandingFile(config.paths.CONFIG_DIR);
  const by = callerAgent(ex) ?? agent ?? "operator";
  let sections: unknown, ladder: unknown;
  return {
    theme: group(
      "Theme",
      "Palette, appearance and custom themes with inline CSS.",
      {
        theme: Type.String({ title: "Theme", default: themeDefaults.theme }),
        appearance: Type.Union(
          [Type.Literal("system"), Type.Literal("dark"), Type.Literal("light")],
          { title: "Appearance", default: "dark" },
        ),
        dark: Type.String({
          title: "Legacy dark palette",
          default: themeDefaults.dark,
        }),
        light: Type.String({
          title: "Legacy light palette",
          default: themeDefaults.light,
        }),
        custom: Type.Array(palette, { title: "Custom palettes", default: [] }),
      },
      async () => {
        const { themes, problems, ...values } =
          await readThemeSettings(themePath);
        return { values, info: { themes, problems } };
      },
      async (fields) => {
        try {
          await writeThemeSettings(themePath, fields);
        } catch (error) {
          throw new HttpError(422, (error as Error).message);
        }
      },
    ),
    branding: group(
      "Name and icon",
      "How this Recurse appears on the home screen.",
      {
        name: nullable("App name", "Use null for the original name."),
        icon: nullable(
          "App icon",
          "Base64 PNG or SVG bytes, or null for the original icon.",
        ),
      },
      async () => {
        const brand = await readBrand(brandPath);
        return {
          values: { name: brand.name, icon: brand.icon?.data ?? null },
          info: brandResponse(brand, config.displayName),
        };
      },
      async ({ name, icon }) => {
        try {
          const bytes = icon == null ? null : Buffer.from(icon, "base64");
          if (bytes && bytes.toString("base64") !== icon)
            throw new Error("Invalid base64 icon.");
          await writeBrand(brandPath, {
            ...(name !== undefined && { name }),
            ...(icon !== undefined && {
              icon: bytes ? brandIcon(new Uint8Array(bytes)) : null,
            }),
          });
        } catch (error) {
          throw new HttpError(422, (error as Error).message);
        }
      },
    ),
    sidebar: group(
      "Sidebar",
      "Arrange agents using a script, reset it or undo the last change.",
      {
        script: nullable(
          "Script",
          "JavaScript source or null for the built-in script.",
        ),
        undo: Type.Boolean({ title: "Undo last change", default: false }),
      },
      async () => {
        const info = await sidebar.view();
        return {
          values: { script: info.custom ? info.script : null },
          info: sections === undefined ? info : { ...info, sections },
        };
      },
      async ({ script, undo }) => {
        if (undo && script !== undefined)
          throw new HttpError(422, "Choose script or undo, not both.");
        try {
          if (undo) await sidebar.undo(by);
          if (script !== undefined) {
            const result = await sidebar.set(script, by);
            if (script !== null) sections = result;
          }
        } catch (error) {
          if (error instanceof SidebarScriptError)
            throw new HttpError(422, error.message);
          throw error;
        }
      },
    ),
    "effort-levels": group(
      "Effort levels",
      "Model and reasoning for each level, and the level new agents start at.",
      {
        default_level: level,
        levels: Type.Record(Type.String(), model, {
          title: "Effort levels",
          default: config.levels.defaultLadder(),
        }),
      },
      async () => {
        const { levels, default_level, ...info } = await read(
          { ...ex, request: new Request(ex.request.url) },
          "GET /api/settings/effort-levels",
        );
        return { values: { levels, default_level }, info: { ...info, ladder } };
      },
      async (fields) => {
        ladder = await mutate(() => config.levels.patchEffortLevels(fields));
      },
    ),
    permissions: group(
      "Permissions",
      "Named sets are copied at agent creation. Existing agents keep their permissions.",
      {
        default: Type.String({
          title: "Default set",
          default: config.env.RECURSE_DEFAULT_PERMISSIONS
            ? "deployment"
            : "permissive",
        }),
        sets: Type.Record(
          Type.String(),
          Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()]),
          {
            title: "Permission sets",
            description: "Give only changed sets. Use null to remove a set.",
            default: {},
          },
        ),
      },
      async () => {
        const { default: initial, sets } = await config.permissions.list();
        return {
          values: {
            default: initial,
            sets: Object.fromEntries(sets.map(({ name, set }) => [name, set])),
          },
          info: { built_in: sets.filter((s) => s.built_in).map((s) => s.name) },
        };
      },
      async ({ sets, default: initial }) =>
        mutate(async () => {
          const edits: Record<string, PermissionSet | null> =
            Object.create(null);
          for (const [name, value] of Object.entries(sets ?? {})) {
            const set = value === null ? null : validSet(value, `set ${name}`);
            if (set) await checkLimits(config, set);
            edits[name] = set;
          }
          await config.permissions.patch({
            ...(sets && { sets: edits }),
            ...(initial !== undefined && { default: initial }),
          });
        }),
    ),
    "default-efforts": group(
      "Default reasoning",
      "Reasoning choices by model.",
      {
        efforts: Type.Record(Type.String(), text, {
          title: "Reasoning by model",
          default: {},
        }),
      },
      async () => ({ values: { efforts: config.models.defaultEfforts() } }),
      ({ efforts }) => mutate(() => config.models.setDefaultEfforts(efforts)),
    ),
    "safety-review-model": group(
      "Safety review model",
      "Review tool calls with the selected model.",
      { model: nullable("Model", "Use null for automatic selection.") },
      async () => {
        const { model, ...info } = await read(
          ex,
          "GET /api/settings/safety-review-model",
        );
        return { values: { model }, info };
      },
      (fields) => post("POST /api/settings/safety-review-model", fields),
    ),
    "prompt-cache-warming": group(
      "Keep prompt cache warm",
      "Keep conversations ready for the next message.",
      { enabled: enabled(true) },
      async () => ({
        values: {
          ...(await read(ex, "GET /api/settings/prompt-cache-warming")),
        },
      }),
      (fields) => post("POST /api/settings/prompt-cache-warming", fields),
    ),
    "idle-compaction": group(
      "Compact idle conversations",
      "Summarize long conversations while idle.",
      {
        enabled: enabled(false),
        minimum_tokens: Type.Integer({
          title: "Minimum tokens",
          minimum: 32000,
          default: 120000,
        }),
      },
      async () => ({
        values: { ...(await read(ex, "GET /api/settings/idle-compaction")) },
      }),
      (fields) =>
        post("POST /api/settings/idle-compaction", {
          enabled: config.compactIdleConversations(),
          ...fields,
        }),
    ),
    "maximum-context-window": group(
      "Maximum context window",
      "Limit how much context a model uses.",
      {
        maximum_context_window: Type.Integer({
          title: "Maximum tokens",
          minimum: MINIMUM_CONTEXT_WINDOW,
          maximum: MAXIMUM_CONTEXT_WINDOW,
          default: DEFAULT_MAXIMUM_CONTEXT_WINDOW,
        }),
      },
      async () => ({
        values: await read(ex, "GET /api/settings/maximum-context-window"),
      }),
      (fields) => post("POST /api/settings/maximum-context-window", fields),
    ),
    "deleted-agent-history": group(
      "Deleted agents’ history",
      "How long deleted agents remain available to restore.",
      {
        days: Type.Integer({
          title: "Days",
          minimum: 1,
          maximum: 36500,
          default: AGENT_HISTORY_RETENTION_DAYS,
        }),
      },
      async () => ({
        values: await read(ex, "GET /api/settings/deleted-agent-history"),
      }),
      (fields) => post("POST /api/settings/deleted-agent-history", fields),
    ),
    notifications: group(
      "Browser notifications",
      "Register a browser for notifications, or remove it by endpoint.",
      {
        subscription: Type.Union(
          [
            Type.Object(
              {
                endpoint: text,
                keys: Type.Object({ p256dh: text, auth: text }),
                expirationTime: Type.Optional(
                  Type.Union([Type.Number(), Type.Null()]),
                ),
              },
              { additionalProperties: false },
            ),
            Type.Object(
              { endpoint: text, remove: Type.Literal(true) },
              { additionalProperties: false },
            ),
          ],
          { title: "Browser subscription", secret: true },
        ),
      },
      async () => ({
        info: await read(ex, "GET /api/settings/notifications"),
        values: {
          subscription: (await notifications.hasDevices()) || undefined,
        },
      }),
      async ({ subscription }) => {
        if (subscription && "remove" in subscription)
          return post("POST /api/settings/notifications/devices/remove", {
            endpoint: subscription.endpoint,
          });
        return post("POST /api/settings/notifications/devices", {
          subscription,
        });
      },
    ),
    hooks: group(
      "Run hooks",
      "Run the configured hook files.",
      { enabled: enabled(true) },
      async () => ({ values: { enabled: config.runHooks() } }),
      (fields) => post("POST /api/settings/hooks/enabled", fields),
    ),
  };
}
