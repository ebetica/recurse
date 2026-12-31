// A group validates every supplied field before its single save. Only declared
// values leave the registry; secret fields report presence, never their value.
import { Value } from "typebox/value";
import { AsyncMutex } from "../../utils";
import type { ApiReply } from "../../shared/api";
import { apiSchema } from "../../shared/api_v1_schema";
import { settingsView } from "../../shared/settings_view";
import { jsonDictBody } from "../request";
import { HttpError, type Exchange, type Router } from "../router";
import { v1 } from "./agents";
import {
  coreSettings,
  type SettingsDeps,
  type SettingGroup,
} from "./settings_groups";

type Fields = Record<string, unknown>;
type Reply = ApiReply<"GET /api/v1/settings/{name}">;

async function view(
  name: string,
  group: SettingGroup,
  submitted?: Fields,
): Promise<Reply> {
  const { values, info } = submitted
    ? { values: submitted, info: undefined }
    : await group.read();
  return { name, ...settingsView(group.schema, values, !submitted), info };
}

export function registerSettings(
  router: Router,
  deps: SettingsDeps & {
    access(ex: Exchange): {
      read(name: string): boolean;
      change(name: string, fields: Fields): boolean | Promise<boolean>;
    };
    plugins?(): Iterable<SettingGroup & { name: string }>;
  },
) {
  const changes = new AsyncMutex();
  const registry = (ex: Exchange, agent?: string) => {
    const groups = new Map(
      Object.entries(coreSettings(router, deps, ex, agent)),
    );
    for (const group of deps.plugins?.() ?? []) groups.set(group.name, group);
    const allowed = deps.access(ex);
    return { groups, allowed };
  };
  const one = (ex: Exchange, agent?: string) => {
    const { groups, allowed } = registry(ex, agent);
    const name = ex.params.name!;
    const group = groups.get(name);
    if (!group) throw new HttpError(404, "Unknown settings group");
    return { name, group, allowed };
  };
  router.api(
    "GET /api/v1/settings",
    v1(async (ex) => {
      const { groups, allowed } = registry(ex);
      return {
        settings: await Promise.all(
          [...groups]
            .filter(([name]) => allowed.read(name))
            .map(([name, group]) => view(name, group)),
        ),
      };
    }),
  );
  router.api(
    "GET /api/v1/settings/{name}",
    v1(async (ex) => {
      const { name, group, allowed } = one(ex);
      if (!allowed.read(name))
        throw new HttpError(403, "Reading these settings is not allowed.");
      return view(name, group);
    }),
  );
  router.api(
    "PATCH /api/v1/settings/{name}",
    v1(async (ex) => {
      const body = await jsonDictBody(ex);
      const request = apiSchema.routes["PATCH /api/v1/settings/{name}"].request;
      if (!Value.Check(request, body))
        throw new HttpError(422, "Provide an object of values.");
      const { values } = body;
      return changes.run(async () => {
        const { name, group, allowed } = one(ex, body.agent);
        for (const [key, value] of Object.entries(values)) {
          const fields = group.schema.properties;
          if (!Object.hasOwn(fields, key) || !Value.Check(fields[key]!, value))
            throw new HttpError(422, `Invalid setting: ${key}`);
        }
        if (!(await allowed.change(name, values)))
          throw new HttpError(403, "Changing these settings is not allowed.");
        if (Object.keys(values).length) {
          try {
            await group.save(values);
          } catch (error) {
            if (
              error instanceof Error &&
              (error.name === "ValueError" ||
                (error instanceof HttpError &&
                  [400, 422].includes(error.status)))
            )
              throw new HttpError(
                422,
                `${Object.keys(values).join(", ")}: ${error.message}`,
              );
            throw error;
          }
        }
        return view(name, group, allowed.read(name) ? undefined : values);
      });
    }),
  );
}
