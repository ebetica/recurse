// Browser Settings and the bundled tool's read-only list.
import type { HookFile } from "./contract";

type Hooks = { enabled: boolean; files: Omit<HookFile, "path" | "scope">[] };
export interface ApiRoutes {
  "GET /api/settings/hooks": { reply: Hooks };
  "POST /api/settings/hooks/file": {
    body: { name: string; source: string };
    reply: Hooks;
  };
  "POST /api/settings/hooks/delete": { body: { name: string }; reply: Hooks };
}
const settings = { owner: "instance owner session required" };
export const addresses = {
  "GET /api/settings/hooks": settings,
  "POST /api/settings/hooks/file": settings,
  "POST /api/settings/hooks/delete": settings,
  "GET /api/hooks-tool/list": { tool: true, unlisted: true },
} as const satisfies Record<
  keyof ApiRoutes | "GET /api/hooks-tool/list",
  object
>;
