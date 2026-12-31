// Named sets live in config/permissions.json beside the other Settings files.
// Creation re-reads the file, so a definition edit applies to the next agent
// and never to a running one (its set was copied at creation).
import { join } from "node:path";
import type { ConfigFiles } from "../config_files";
import { modelStep } from "../utils";
import { loggedSet, PERMISSIONS_TRACE } from "./trace";
import {
  isBuiltIn,
  PERMISSIVE,
  realFolders,
  sameSet,
  CUSTOM,
  DEPLOYMENT,
  validDefinitions,
  validSet,
  type Definitions,
  type PermissionSet,
} from "./sets";

const PERMISSIONS_FILE_NAME = "permissions.json";
const MODEL_READ_ONLY: PermissionSet = {
  tools: [],
  messages: "family",
  subagents: "none",
};

/** The file in the instance's config directory. */
const permissionsFile = (configDir: string) =>
  join(configDir, PERMISSIONS_FILE_NAME);

export type PermissionRequest =
  | { name: string }
  | { json: unknown }
  | Record<string, never>;

interface StoredFile {
  default?: string;
  sets?: Record<string, unknown>;
}

function invalidRequest(message: string): Error {
  const error = new Error(message);
  error.name = "ValueError";
  return error;
}

export class PermissionSets {
  /**
   * `deploymentJson` reads RECURSE_DEFAULT_PERMISSIONS: a JSON set, built in as
   * `deployment`, the default until Settings chooses another; invalid fails.
   */
  constructor(
    private readonly files: ConfigFiles,
    private readonly configDir: string,
    private readonly deploymentJson: () => string | undefined = () => undefined,
  ) {}

  private deploymentSet(): PermissionSet | undefined {
    const json = this.deploymentJson();
    if (!json) return undefined;
    let value: unknown;
    try {
      value = JSON.parse(json);
    } catch {
      throw invalidRequest("RECURSE_DEFAULT_PERMISSIONS is not valid JSON");
    }
    return validSet(value, "RECURSE_DEFAULT_PERMISSIONS");
  }

  /** Why RECURSE_DEFAULT_PERMISSIONS is unusable; null when valid or unset. */
  deploymentProblem(): string | null {
    try {
      this.deploymentSet();
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  }

  /** Whether `name` is built in, so Settings can't edit or remove it. */
  private builtIn(name: string): boolean {
    return isBuiltIn(name) || (name === DEPLOYMENT && !!this.deploymentJson());
  }

  get path(): string {
    return permissionsFile(this.configDir);
  }

  /** Await external edits before a creation reads the definitions. */
  refresh(): Promise<void> {
    return this.files.refresh(this.path);
  }

  /** The validated definitions; throws a ValueError for an invalid file. */
  definitions(): Definitions {
    const definitions = validDefinitions(
      this.files.json(this.path) ?? undefined,
      this.deploymentSet(),
    );
    if (PERMISSIONS_TRACE !== undefined) this.traceEdits(definitions);
    return definitions;
  }

  // Traces start from the model's Init: every name read-only, permissive default.
  private traced: Definitions = { default: PERMISSIVE, sets: {} };
  private traceEdits(definitions: Definitions): void {
    for (const [name, set] of Object.entries(definitions.sets)) {
      const before = Object.hasOwn(this.traced.sets, name)
        ? this.traced.sets[name]!
        : MODEL_READ_ONLY;
      if (name === PERMISSIVE || sameSet(before, set)) continue;
      modelStep("Permissions", "EditDefinition", PERMISSIONS_TRACE, {
        params: [null, name, loggedSet(set)],
      });
    }
    if (definitions.default !== this.traced.default)
      modelStep("Permissions", "SetDefault", PERMISSIONS_TRACE, {
        params: [null, definitions.default],
      });
    this.traced = definitions;
  }

  /**
   * Every set name when the file defines a set of its own; empty when it
   * defines none or is invalid, so the prompt then stays unchanged.
   */
  promptNames(): string[] {
    try {
      const file = this.files.json(this.path);
      const own = (file as { sets?: object } | undefined)?.sets;
      if (!own || !Object.keys(own).length) return [];
      return Object.keys(this.definitions().sets);
    } catch {
      return [];
    }
  }

  /** Settings' view: the default and every set, built-ins first and marked. */
  async list(): Promise<{
    default: string;
    sets: { name: string; built_in: boolean; set: PermissionSet }[];
  }> {
    await this.refresh();
    const definitions = this.definitions();
    return {
      default: definitions.default,
      sets: Object.entries(definitions.sets).map(([name, set]) => ({
        name,
        built_in: this.builtIn(name),
        set,
      })),
    };
  }

  save(name: string, set: unknown): Promise<void> {
    if (this.builtIn(name)) throw invalidRequest(`${name} is built in`);
    return this.patch({ sets: { [name]: validSet(set, `set ${name}`) } });
  }

  remove(name: string): Promise<void> {
    return this.patch({ sets: { [name]: null } });
  }

  setDefault(name: string): Promise<void> {
    return this.patch({ default: name });
  }

  /** Validate the default and all edits together before replacing the file. */
  patch(fields: {
    default?: string;
    sets?: Record<string, PermissionSet | null>;
  }): Promise<void> {
    return this.change((file) => {
      const next = { ...file };
      if (fields.default !== undefined) next.default = fields.default;
      if (fields.sets) {
        const sets = new Map(Object.entries(file.sets ?? {}));
        for (const [name, set] of Object.entries(fields.sets)) {
          if (this.builtIn(name)) throw invalidRequest(`${name} is built in`);
          if (set !== null) sets.set(name, set);
          else {
            if (!sets.delete(name))
              throw invalidRequest(`no permission set ${name}`);
            if (next.default === name)
              throw invalidRequest(
                `${name} is the default; choose another first`,
              );
          }
        }
        next.sets = Object.fromEntries(sets);
      }
      return next;
    });
  }

  private async change(edit: (file: StoredFile) => StoredFile): Promise<void> {
    await this.refresh();
    await this.files.writeJson(this.path, () => {
      const current = this.files.json(this.path);
      const next = edit(
        current && typeof current === "object" ? (current as StoredFile) : {},
      );
      validDefinitions(next, this.deploymentSet());
      return next;
    });
  }

  /** Resolve a request to its name and set; throws a ValueError when unknown. */
  async resolve(
    request: PermissionRequest,
  ): Promise<{ name: string; set: PermissionSet }> {
    if ("json" in request)
      return {
        name: CUSTOM,
        set: await realFolders(validSet(request.json, "--permissions-json")),
      };
    const definitions = this.definitions();
    const name = "name" in request ? request.name : definitions.default;
    if (!Object.hasOwn(definitions.sets, name)) {
      const error = new Error(
        `unknown permission set ${name}; choose from ${Object.keys(definitions.sets).join(", ")}`,
      );
      error.name = "ValueError";
      throw error;
    }
    return { name, set: await realFolders(definitions.sets[name]!) };
  }
}
