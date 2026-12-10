// Runs approved bash through ensure-rtk's pinned RTK (server env). The run equals
// the reviewed bytes plus only the pinned path where `rtk rewrite` put `rtk` at a
// real command start (atCommandStart), or `cat F` / `head -N F` / `tail -n N F`
// → `rtk read`; anything else (reviewed `rtk`, `rtk git commit`) runs unchanged.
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
const lineLimit =
  /(head|tail) (?:-n ?|-)([0-9]+) ([A-Za-z0-9_./~+,:@%=-]+)(?=$|[ \t]*(?:[;&|)\n]|2>))/y;

/** Whether bash would start a new command right after `prefix`: outside quotes,
 * comments, substitutions, `${…}`, `$'…'`, `((` and heredocs, after an
 * unescaped separator or newline. */
function atCommandStart(prefix: string): boolean {
  let quote = "",
    comment = false,
    start = true;
  for (let k = 0; k < prefix.length; k++) {
    const c = prefix[k]!;
    if (comment) {
      comment = c !== "\n";
      start = !comment;
    } else if (quote === "'") {
      if (c === "'") quote = "";
    } else if (c === "\\") {
      k++;
      start = false;
    } else if (c === "`" || /^(\$[('"{]|\(\()/.test(prefix.slice(k, k + 2))) {
      return false;
    } else if (quote) {
      if (c === '"') quote = "";
    } else if (c === "'" || c === '"') {
      quote = c;
      start = false;
    } else if (prefix.startsWith("<<", k)) {
      return false;
    } else if (
      c === "#" &&
      (k === 0 || " \t\n;&|()".includes(prefix[k - 1]!))
    ) {
      comment = true;
    } else if (c === "\n") {
      start = true;
    } else if (";&|(".includes(c)) {
      start = !"<>".includes(prefix[k - 1] ?? "");
    } else if (c !== " " && c !== "\t") {
      start = false;
    }
  }
  return !quote && !comment && start;
}

/** `command` with the pinned RTK path applied exactly where `rewritten` only
 * adds RTK as the module header allows, else undefined. */
function pinRewrite(
  command: string,
  rewritten: string,
  rtk: string,
): string | undefined {
  if (/\brtk\b/.test(command)) return undefined;
  let out = "",
    i = 0,
    j = 0;
  while (j < rewritten.length) {
    const start =
      rewritten.startsWith("rtk ", j) && atCommandStart(command.slice(0, i));
    if (start && rewritten.startsWith("rtk read ", j)) {
      if (command.startsWith("cat ", i)) {
        out += `${quote(rtk)} read `;
        i += 4;
        j += 9;
        continue;
      }
      lineLimit.lastIndex = i;
      const m = lineLimit.exec(command);
      const want =
        m &&
        `rtk read ${m[3]} --${m[1] === "head" ? "max" : "tail"}-lines ${m[2]}`;
      if (!m || !want || !rewritten.startsWith(want, j)) return undefined;
      out += quote(rtk) + want.slice(3);
      i = lineLimit.lastIndex;
      j += want.length;
      continue;
    }
    if (start && rewritten.startsWith("rtk ", j)) {
      out += `${quote(rtk)} `;
      j += 4;
      continue;
    }
    if (command[i] !== rewritten[j]) return undefined;
    out += command[i];
    i++;
    j++;
  }
  if (command.slice(i).trim()) return undefined;
  return out + command.slice(i);
}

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
            !command.trim()
          )
            return;
          let rewritten: string | undefined;
          try {
            const { cwd, env } = await scope();
            if (env.RTK_DISABLED === "1") return;
            // `rtk read` and friends exit 1 without a config directory, so a
            // rewrite would break a command that runs fine as written.
            if (!env.HOME && !env.CLAUDE_CONFIG_DIR) return;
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
          const pinnedCommand = pinRewrite(command, rewritten, rtk);
          if (!pinnedCommand) return undefined;
          return { arguments: { ...call.arguments, command: pinnedCommand } };
        },
      }),
    ],
  });
}
