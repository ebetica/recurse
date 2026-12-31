// The settings group can turn Hooks back on when its file routes are unavailable.
import { requireOwner } from "./backend_keys";
import { apiBody } from "./request";
import { HttpError, jsonResponse, type Router } from "./router";

export function registerHooksSwitch(
  router: Router,
  turn: (on: boolean) => Promise<void>,
) {
  router.reply("POST /api/settings/hooks/enabled", async (ex) => {
    requireOwner(ex);
    const { enabled } = await apiBody<"POST /api/settings/hooks/enabled">(ex);
    if (typeof enabled !== "boolean")
      throw new HttpError(400, "Choose whether hooks run.");
    await turn(enabled);
    if (!enabled)
      return jsonResponse({ enabled: false, files: [] }, 200, {
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      });
    const read = router.match("GET", "/api/settings/hooks");
    if (!read?.full) throw new HttpError(503, "Plugin unavailable");
    return read.route.handler(ex);
  });
}
