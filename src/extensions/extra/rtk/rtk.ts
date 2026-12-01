// Rewrite approved bash only via ensure-rtk's checked absolute RTK path and the
// server (not agent) env; command-position `rtk` becomes that path. Any other
// `rtk` word, no pinned path, disabled RTK or a failed rewrite keeps the
// reviewed command, as does an `rtk git commit` (RTK drops commit-hook output).
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";
const exec = promisify(execFile);
type Scope = { cwd: string; env: Record<string, string> };

/** The absolute RTK path ./scripts/ensure-rtk.sh checked for this checkout
 * (`ready:<version>:<path>`). The launcher runs it before the server starts,
 * so one read per process holds. */
async function pinnedRtk(buildDir: string): Promise<string | undefined> {
  try {
    const status = (await readFile(join(buildDir, ".rtk-status"), "utf8"))
      .trim()
      .match(/^ready:[^:]*:(\/.+)$/);
    return status?.[1];
  } catch {
    return undefined;
  }
}

interface RtkOptions {
  scope(): Promise<Scope>;
  buildDir: string;
  /** Server environment without agent overrides. */
  baseEnv: Record<string, string>;
}

let pinned: Promise<string | undefined> | undefined;

export function createRtk(options: RtkOptions) {
  return {
    extensions: [
      rtkExtension(
        options.scope,
        (pinned ??= pinnedRtk(options.buildDir)),
        options.baseEnv,
      ),
    ],
  };
}

const quote = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`;

export function rtkExtension(
  scope: () => Promise<Scope>,
  pinned: string | undefined | Promise<string | undefined>,
  baseEnv: Record<string, string>,
) {
  return defineExtension({
    name: "recurse-rtk",
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call) => {
          const rtk = await pinned;
          if (!rtk) return;
          const command = call.arguments.command;
          if (
            call.name !== "bash" ||
            typeof command !== "string" ||
            !command.trim() ||
            command.startsWith("rtk ")
          )
            return;
          let rewritten: string | undefined;
          try {
            const { cwd, env } = await scope();
            if (env.RTK_DISABLED === "1") return;
            const { stdout } = await exec(rtk, ["rewrite", command], {
              cwd,
              env: baseEnv,
              timeout: 2000,
              maxBuffer: 1024 * 1024,
            });
            rewritten = stdout.trim();
          } catch (error) {
            // Spec: RTK advisory exit 3 still carries a valid rewrite.
            const result = error as {
              code?: number;
              stdout?: string;
              killed?: boolean;
            };
            if (!result.killed && result.code === 3)
              rewritten = result.stdout?.trim();
          }
          if (
            !rewritten ||
            rewritten === command ||
            /\brtk\s+git\b.*\bcommit\b/s.test(rewritten)
          )
            return undefined;
          const pinnedCommand = rewritten.replace(
            /(^|[;&|(]\s*)rtk(?=\s)/g,
            (_, before: string) => before + quote(rtk),
          );
          // Fail closed: any other `rtk` word would resolve through PATH.
          if (/\brtk\b/.test(pinnedCommand.replaceAll(quote(rtk), "")))
            return undefined;
          return { arguments: { ...call.arguments, command: pinnedCommand } };
        },
      }),
    ],
  });
}
