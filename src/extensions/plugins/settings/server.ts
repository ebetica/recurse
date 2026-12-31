// Native settings share validation and connection operations with Settings.
// The recurse-settings skill beside this file holds usage.
// Mutations require user requests; custom CSS uses shared theme validation.
// Tree links name local roots without granting access or changing state.
import { Type } from "typebox";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineTool } from "@earendil-works/pi-durable";
import { onDemand, type PluginServer } from "recurse/plugin";
import { MAX_THEME_CSS_LENGTH, type ThemePalette } from "recurse/theme";
import { actions, actionNames } from "./contract";

const environmentLabel = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const SETTINGS_SKILL = fileURLToPath(
  new URL("./skills/recurse-settings/SKILL.md", import.meta.url),
);

/** Import Ghostty palette keys; shared theme validation checks colours. */
function ghosttyPalette(name: string, text: string): ThemePalette {
  const result: ThemePalette = {
    name: name.trim(),
    background: "",
    foreground: "",
    palette: [],
  };
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(
      /^\s*(background|foreground|palette)\s*=\s*(.*?)\s*$/,
    );
    if (!match) continue;
    const hex = (value: string) =>
      value.startsWith("#") ? value : `#${value}`;
    if (match[1] === "background" || match[1] === "foreground")
      result[match[1]] = hex(match[2]!);
    else {
      const slot = match[2]!.match(/^(\d+)\s*=\s*(\S+)$/);
      if (!slot || Number(slot[1]) > 15)
        throw new Error("Invalid Ghostty palette slot (expected 0-15).");
      result.palette[Number(slot[1])] = hex(slot[2]!);
    }
  }
  if (Array.from({ length: 16 }, (_, i) => result.palette[i]).some((c) => !c))
    throw new Error("Ghostty theme requires all 16 palette slots.");
  return result;
}

/** Bound file reads before shared character-count validation. */
async function readThemeCss(path: string): Promise<string> {
  const css = await Bun.file(path)
    .slice(0, MAX_THEME_CSS_LENGTH * 4 + 1)
    .text();
  if (css.length > MAX_THEME_CSS_LENGTH)
    throw new Error(
      `Custom CSS must contain at most ${MAX_THEME_CSS_LENGTH} characters.`,
    );
  return css;
}

function required<T>(value: T | undefined, name: string): T {
  if (value === undefined)
    throw new Error(`${name} is required for this action.`);
  return value;
}

export default ({ api, wrap }: PluginServer) => {
  wrap("agent.tools", (next) => (agent) => [
    ...next(agent),
    defineTool({
      name: "recurse_settings",
      ...onDemand(
        "view or change Recurse itself: theme, effort levels and their models, sidebar, remotes, environments, permission sets, app name and icon, and links to agents.",
      ),
      description:
        "View or change Recurse settings. set_level applies to new agents and agents whose level is chosen again.\n" +
        `Read ${SETTINGS_SKILL} first for how the actions work.`,
      parameters: Type.Object({
        action: Type.Union(actionNames.map((action) => Type.Literal(action))),
        label: Type.Optional(
          Type.String({
            description: "Remote (1-6 characters) or environment (1-63) label.",
          }),
        ),
        url: Type.Optional(
          Type.String({
            description:
              "Remote URL, or environment address for add_environment.",
          }),
        ),
        script: Type.Optional(
          Type.String({
            description:
              "The complete sidebar script for set_sidebar_script, inline.",
          }),
        ),
        conversations: Type.Optional(
          Type.Array(Type.String(), {
            minItems: 1,
            maxItems: 100,
            description:
              "Local conversation ids for share_link; children resolve to their root trees.",
          }),
        ),
        level: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: 6,
          }),
        ),
        model: Type.Optional(
          Type.String({ description: "Exact Pi model id for set_level." }),
        ),
        reasoning: Type.Optional(
          Type.String({
            description:
              "set_level reasoning: off, minimal, low, medium, high, xhigh or max.",
          }),
        ),
        name: Type.Optional(
          Type.String({
            description:
              "App name for set_name, or theme name for select_theme, add_theme or remove_theme. Select system to follow the device.",
          }),
        ),
        appearance: Type.Optional(
          Type.Union([
            Type.Literal("system"),
            Type.Literal("dark"),
            Type.Literal("light"),
          ]),
        ),
        dark: Type.Optional(
          Type.String({
            description:
              "Legacy dark palette name for select_theme; supply light too.",
          }),
        ),
        light: Type.Optional(
          Type.String({
            description:
              "Legacy light palette name for select_theme; supply dark too. Mismatched pairs keep dark.",
          }),
        ),
        path: Type.Optional(
          Type.String({
            description:
              "PNG/SVG file for set_icon, Ghostty palette file for add_theme, or environment token file for add_environment; relative to current cwd. No stdin.",
          }),
        ),
        css_path: Type.Optional(
          Type.String({
            description:
              "CSS file for add_theme or selecting an existing custom theme; at most 50,000 characters, relative to cwd.",
          }),
        ),
      }),
      executionMode: "sequential",
      async execute(args, call, context) {
        const here = (await call.agent(context)).cwd ?? call.env!.cwd;
        const [, name, field, operation] = actions[args.action];
        const get = () => api("GET /settings/{name}", { name });
        const patch = async (values: Record<string, unknown>) => {
          try {
            return await api("PATCH /settings/{name}", {
              name,
              values,
              ...(name === "sidebar" && { agent: agent.id }),
            });
          } catch (error) {
            if (error instanceof Error) {
              const prefix = Object.keys(values).join(", ") + ": ";
              if (error.message.startsWith(prefix))
                throw new Error(error.message.slice(prefix.length));
            }
            throw error;
          }
        };
        let result: unknown;
        if (args.action === "add_remote" || args.action === "list_remotes") {
          if (args.action === "add_remote") {
            const label = required(args.label, "label");
            const url = required(args.url, "url");
            await api("POST /remotes", { label, url, requested_by: agent.id });
            result = {
              ok: true,
              note: `Backend ${label} (${url}) needs sign-in: ask the user to enter its password in Settings → Access → Remotes.`,
            };
          } else result = (await api("GET /remotes")).remotes;
        } else if (
          args.action.endsWith("_environment") ||
          args.action === "list_environments"
        ) {
          if (args.action === "add_environment") {
            const token = (
              await readFile(resolve(here, required(args.path, "path")), "utf8")
            ).trim();
            const label = required(args.label, "label");
            const address = required(args.url, "url");
            if (!environmentLabel.test(label) || label === "local")
              throw new Error(
                "An environment label is 1-63 lowercase letters, digits or dashes, starts with a letter or digit, and is not local",
              );
            result = await api("POST /environments", { label, address, token });
          } else if (args.action === "remove_environment") {
            const label = required(args.label, "label");
            if (!environmentLabel.test(label))
              throw new Error(`environment ${label} is not configured`);
            result = await api("DELETE /environments/{label}", { label });
          } else
            result = await api("GET /environments", {
              viewer: agent.environment(agent.id),
            });
        } else if (name === "permissions") {
          const set: unknown =
            args.action === "set_permissions"
              ? JSON.parse(
                  await readFile(
                    resolve(here, required(args.path, "path")),
                    "utf8",
                  ),
                )
              : null;
          if (
            args.action === "set_permissions" &&
            (!set || typeof set !== "object" || Array.isArray(set))
          )
            throw new Error(
              `set ${required(args.name, "name")} must be a JSON object`,
            );
          const listed = field
            ? await patch({
                [field]:
                  field === "default"
                    ? required(args.name, "name")
                    : { [required(args.name, "name")]: set },
              })
            : await get();
          const builtIn = new Set(listed.info!.built_in as string[]);
          result = {
            default: listed.values.default,
            sets: Object.fromEntries(
              Object.entries(listed.values.sets as Record<string, unknown>).map(
                ([key, set]) => [
                  key,
                  `${builtIn.has(key) ? "built in; " : ""}${JSON.stringify(set)}`,
                ],
              ),
            ),
          };
        } else if (name === "sidebar") {
          const reply = field
            ? await patch({
                [field]:
                  field === "undo"
                    ? true
                    : operation === "reset"
                      ? null
                      : required(args.script, "script"),
              })
            : await get();
          result =
            args.action === "set_sidebar_script"
              ? { sections: reply.info!.sections }
              : reply.info;
        } else if (args.action === "share_link") {
          const conversations = required(args.conversations, "conversations");
          if (!conversations.length || conversations.length > 100)
            throw new Error("conversations must contain 1-100 ids.");
          const roots = new Set<string>();
          for (const target of conversations) {
            let cid = target;
            const seen = new Set<string>();
            while (true) {
              if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(cid))
                throw new Error("share_link requires local conversation ids.");
              if (seen.has(cid))
                throw new Error(`Invalid ancestry for '${target}'.`);
              seen.add(cid);
              const row = await api("GET /agents/{id}", { id: cid }).catch(
                (error) => {
                  if (error.status === 404) return null;
                  throw error;
                },
              );
              if (!row) throw new Error(`No live conversation '${cid}'.`);
              const parent = row.side_of || row.parent;
              if (!parent) break;
              if (typeof parent !== "string")
                throw new Error(`Invalid ancestry for '${target}'.`);
              cid = parent;
            }
            roots.add(cid);
          }
          result = {
            url: `#trees=${[...roots].join(",")}`,
            note: "Append this fragment to this instance's public URL; existing sign-in is required.",
          };
        } else if (name === "branding") {
          const value =
            operation === "reset"
              ? null
              : field === "name"
                ? required(args.name, "name")
                : Buffer.from(
                    await Bun.file(resolve(here, required(args.path, "path")))
                      .slice(0, 1024 * 1024 + 1)
                      .arrayBuffer(),
                  ).toString("base64");
          result = (await patch({ [field!]: value })).info;
        } else if (args.action === "levels") {
          const { values, info } = await get();
          const reachability = info!.reachability as Record<
            string,
            { reachable: boolean; reason?: string }
          >;
          result = {
            levels: Object.fromEntries(
              Object.entries(values.levels as Record<string, object>).map(
                ([level, entry]) => {
                  const flag = reachability[level];
                  return [
                    level,
                    flag && !flag.reachable
                      ? { ...entry, unreachable: flag.reason || "unreachable" }
                      : entry,
                  ];
                },
              ),
            ),
            default_level: values.default_level,
          };
        } else if (args.action === "set_level") {
          result = (
            await patch({
              levels: {
                [required(args.level, "level")]: {
                  model: required(args.model, "model"),
                  reasoning: required(args.reasoning, "reasoning"),
                },
              },
            })
          ).info!.ladder;
        } else {
          const read = async (fields?: Record<string, unknown>) => {
            const { schema, values, info } = await (fields
              ? patch(fields)
              : get());
            return { ...values, ...info, defaults: schema.default } as {
              theme: string;
              dark: string;
              light: string;
              appearance: string;
              custom: ThemePalette[];
              themes: { name: string; appearance: string }[];
              problems: unknown;
              defaults: Record<string, unknown>;
            };
          };
          let settings = await read();
          if (args.action === "add_theme") {
            const file = required(args.path, "path");
            if (file === "-")
              throw new Error(
                "A palette file is required; stdin is not supported.",
              );
            const palette = ghosttyPalette(
              required(args.name, "name"),
              await readFile(resolve(here, file), "utf8"),
            );
            if (args.css_path !== undefined)
              palette.css = await readThemeCss(resolve(here, args.css_path));
            settings = await read({
              custom: [
                ...settings.custom.filter((p) => p.name !== palette.name),
                palette,
              ],
            });
          } else if (args.action === "remove_theme") {
            const name = required(args.name, "name").trim();
            if (!settings.custom.some((p) => p.name === name))
              throw new Error("Unknown custom theme.");
            const fields: Record<string, unknown> = {
              custom: settings.custom.filter((p) => p.name !== name),
            };
            for (const field of ["theme", "dark", "light"] as const)
              if (settings[field] === name)
                fields[field] = settings.defaults[field];
            settings = await read(fields);
          } else if (args.action === "select_theme") {
            const name = required(args.name, "name");
            if ((args.dark === undefined) !== (args.light === undefined))
              throw new Error("Supply both dark and light palette names.");
            let custom: ThemePalette[] | undefined;
            if (args.css_path !== undefined) {
              if (!settings.custom.some((p) => p.name === name))
                throw new Error("CSS can only be attached to a custom theme.");
              const css = await readThemeCss(resolve(here, args.css_path));
              custom = settings.custom.map((p) =>
                p.name === name ? { ...p, css } : p,
              );
            }
            settings = await read({
              ...(custom === undefined ? {} : { custom }),
              theme:
                name === "system" && args.dark === undefined
                  ? settings.theme
                  : name,
              ...(name === "system" && args.dark === undefined
                ? { appearance: "system" }
                : {}),
              ...(args.appearance === undefined
                ? {}
                : { appearance: args.appearance }),
              ...(args.dark === undefined
                ? {}
                : { dark: args.dark, light: args.light }),
            });
          }
          result = {
            theme: settings.theme,
            appearance: settings.appearance,
            themes: settings.themes.map(({ name, appearance }) => ({
              name,
              appearance,
            })),
            custom: settings.custom.map((p) => p.name),
            problems: settings.problems,
          };
        }
        return {
          output: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      },
    }),
  ]);
};
