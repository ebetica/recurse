// The page can display the installation address; the public list omits it.
import type { OwnPlugins } from "../../extensions/plugins/own";
import { HttpError, type Router } from "../router";
import { accountHandlers } from "./account_handlers";

export async function changePlugin<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(
      400,
      error instanceof Error ? error.message : String(error),
    );
  }
}

export function registerPluginManagement(
  router: Router,
  own: OwnPlugins,
  list: OwnPlugins["list"],
) {
  const { register } = accountHandlers(router);
  const state = async () => ({
    plugins: (await list()).map((p) => {
      const { name, title, description, on, error, stops } = p;
      return { name, title, description, on, error, stops };
    }),
  });
  const find = async (name: string, installed = false) => {
    if (
      !(await list()).some(
        (p) => p.name === name && (!installed || p.installed),
      )
    )
      throw new HttpError(404, "No such plugin.");
    return name;
  };
  register("GET /api/v1/plugins", state);
  register("POST /api/v1/plugins", async (ex, { from }) => {
    ex.disableTimeout();
    if (!from.trim())
      throw new HttpError(422, "Supply a folder or Git address in from.");
    await changePlugin(() => own.install(from.trim()));
    return state();
  });
  register("PATCH /api/v1/plugins/{name}", async (ex, body) => {
    ex.disableTimeout();
    if ("update" in body) {
      const name = await find(ex.params.name!);
      const update = await changePlugin(() => own.update(name, body.discard));
      return { ...(await state()), ...update };
    }
    const name = await find(ex.params.name!);
    await changePlugin(() => own.turn(name, body.on));
    return state();
  });
  register("DELETE /api/v1/plugins/{name}", async (ex, { discard }) => {
    ex.disableTimeout();
    const name = await find(ex.params.name!, true);
    await changePlugin(() => own.remove(name, discard === true));
    return state();
  });
}
