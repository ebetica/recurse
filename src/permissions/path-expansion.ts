// Tool paths in permission checks, safety review and execution.
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { readEnvironmentOverrides } from "../permissions/overrides";

// Match Pi Durable's tool-path spelling without rewriting the submitted path.
export function piToolPath(path: string): string | undefined {
  let value = path;
  if (value === "~" || value.startsWith("~/"))
    // startup-home: Pi's tool paths expand ~ with os.homedir(), so this must match
    value = homedir() + value.slice(1);
  if (value.startsWith("file://")) {
    try {
      value = fileURLToPath(value);
    } catch {
      return undefined;
    }
  }
  return value;
}

const VARIABLE = /\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})/g;
const PATH_FIELDS: Readonly<Record<string, readonly string[]>> = {
  read: ["path"],
  edit: ["path"],
  write: ["path"],
  grep: ["path"],
  find: ["path"],
  artifact: ["from_file", "set_file"],
};

function expandHome(raw: string, env: NodeJS.ProcessEnv): string {
  if (raw !== "~" && !raw.startsWith("~/")) return raw;
  if (env.HOME === undefined) throw new Error("unknown variable $HOME in path");
  return env.HOME + raw.slice(1);
}

function expandPath(raw: string, env: NodeJS.ProcessEnv): string {
  return expandHome(raw, env).replace(
    VARIABLE,
    (_reference, name: string | undefined, braced: string | undefined) => {
      const variable = name ?? braced!;
      const value = env[variable];
      if (value === undefined)
        throw new Error(`unknown variable $${variable} in path`);
      return value;
    },
  );
}

export async function effectiveEnv(
  env: NodeJS.ProcessEnv,
): Promise<NodeJS.ProcessEnv> {
  const effective = { ...env };
  for (const override of (await readEnvironmentOverrides(env)).values()) {
    effective[override.name] = override.value;
  }
  return effective;
}

/** Mutate Pi's validated tool input before review and execution. */
export async function expandToolCallPaths(
  toolName: string,
  input: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  // Substituting $NAME into a load path could put a loaded secret in review or errors.
  if (toolName === "env_vars") {
    if (input.action === "load" && typeof input.path === "string")
      input.path = expandHome(input.path, await effectiveEnv(env));
    return;
  }
  const fields = PATH_FIELDS[toolName];
  if (!fields) return;
  const effective = await effectiveEnv(env);
  for (const field of fields) {
    if (typeof input[field] === "string")
      input[field] = expandPath(input[field], effective);
  }
}
