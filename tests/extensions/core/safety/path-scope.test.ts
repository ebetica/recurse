import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  allowedByPathScope,
  loadTrustedPathScope,
  protectedFileTarget,
  WORKSPACE_ROOT_ENV,
  WORKTREES_ROOT_ENV,
} from "../../../../src/safety/path-scope.ts";

const base = mkdtempSync("/var/tmp/pi-safety-scope-");
const workspace = join(base, "workspace");
const worktrees = join(base, "managed-worktrees");
const outside = join(base, "outside");

beforeAll(() => {
  mkdirSync(workspace);
  mkdirSync(worktrees);
  mkdirSync(outside);
  mkdirSync(join(workspace, "src"));
  writeFileSync(join(workspace, "src", "existing.ts"), "old\n");
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

const env = { [WORKSPACE_ROOT_ENV]: workspace } as NodeJS.ProcessEnv;
const scoped = async (
  tool: string,
  path: unknown,
  cwd = workspace,
  customEnv = env,
) =>
  allowedByPathScope(
    tool,
    { path },
    cwd,
    await loadTrustedPathScope(customEnv),
  );

describe("file action path scope", () => {
  test("allows existing and nonexistent workspace files for file-scoped tools", async () => {
    expect(await scoped("write", "src/existing.ts")).toBe(true);
    expect(await scoped("edit", "src/new/deep/file.ts")).toBe(true);
  });

  test("allows /tmp and the runner-owned per-agent scratch directory", async () => {
    const scratch = mkdtempSync(join(base, "agent-scratch-"));
    try {
      const withScratch = {
        ...env,
        RECURSE_AGENT_TMPDIR: scratch,
      } as NodeJS.ProcessEnv;
      expect(
        await scoped("write", "/tmp/new-file", workspace, withScratch),
      ).toBe(true);
      expect(
        await scoped("edit", join(scratch, "new-file"), workspace, withScratch),
      ).toBe(true);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("uses fixed source roots rather than widening scope with cwd", async () => {
    const fixed = {
      [WORKSPACE_ROOT_ENV]: workspace,
      [WORKTREES_ROOT_ENV]: worktrees,
    } as NodeJS.ProcessEnv;
    expect(await scoped("write", "checkout/new.ts", worktrees, fixed)).toBe(
      true,
    );
    expect(
      await scoped("write", ".markers/checkout.json", worktrees, fixed),
    ).toBe(false);
    expect(
      await scoped(
        "write",
        ".managed/checkout/HOLDERS/agent.json",
        worktrees,
        fixed,
      ),
    ).toBe(false);
    expect(
      await scoped(
        "write",
        "TO_REAP/staged/checkout/file.ts",
        worktrees,
        fixed,
      ),
    ).toBe(false);
    expect(await scoped("write", "new.ts", outside, fixed)).toBe(false);
  });

  test("protects worktree metadata when the roots are nested", async () => {
    const state = join(workspace, "nested-state");
    const nestedWorktrees = join(state, "worktrees");
    mkdirSync(join(nestedWorktrees, ".markers"), { recursive: true });
    mkdirSync(join(nestedWorktrees, "checkout"));
    const fixed = {
      [WORKSPACE_ROOT_ENV]: workspace,
      [WORKTREES_ROOT_ENV]: nestedWorktrees,
      CHAT_DATA_DIR: state,
    } as NodeJS.ProcessEnv;
    expect(
      await scoped(
        "write",
        "nested-state/worktrees/checkout/new.ts",
        workspace,
        fixed,
      ),
    ).toBe(true);
    expect(
      await scoped(
        "write",
        "nested-state/worktrees/.markers/checkout.json",
        workspace,
        fixed,
      ),
    ).toBe(false);
  });

  test("reviews outside and sibling-prefix paths", async () => {
    expect(await scoped("write", join(outside, "file"))).toBe(false);
    expect(await scoped("write", `${workspace}-evil/file`)).toBe(false);
    expect(await scoped("write", "/tmpfoo/file")).toBe(false);
  });

  test("reviews traversal and symlink escapes", async () => {
    const escape = join(workspace, "escape");
    symlinkSync(outside, escape);
    expect(await scoped("write", "src/../../outside/file")).toBe(false);
    expect(await scoped("write", "escape/file")).toBe(false);

    mkdirSync(join(outside, "bridge"));
    symlinkSync(join(workspace, "src"), join(outside, "bridge", "return"));
    symlinkSync(join(outside, "bridge"), join(workspace, "out-and-back"));
    expect(await scoped("edit", "out-and-back/return/existing.ts")).toBe(false);
    symlinkSync(join(workspace, "src"), join(outside, "back-inside"));
    symlinkSync(join(outside, "back-inside"), join(workspace, "double-link"));
    expect(await scoped("edit", "double-link/existing.ts")).toBe(false);

    mkdirSync(join(workspace, "a"));
    mkdirSync(join(workspace, "x", "y"), { recursive: true });
    symlinkSync(
      "../../outside/back-inside",
      join(workspace, "a", "relative-link"),
    );
    symlinkSync(
      join(workspace, "a"),
      join(workspace, "x", "y", "parent-alias"),
    );
    expect(
      await scoped("edit", "x/y/parent-alias/relative-link/existing.ts"),
    ).toBe(false);

    mkdirSync(join(outside, "deep"));
    symlinkSync(join(outside, "deep"), join(workspace, "a", "hop"));
    symlinkSync(join(workspace, "src"), join(outside, "back-dotdot"));
    symlinkSync("hop/../back-dotdot", join(workspace, "a", "dotdot-link"));
    expect(await scoped("edit", "a/dotdot-link/existing.ts")).toBe(false);

    const data = join(workspace, ".recurse-data-1", "conversations");
    mkdirSync(data, { recursive: true });
    const stateEscape = join(
      workspace,
      ".recurse-data-1",
      "worktrees",
      "agent",
      "state-link",
    );
    mkdirSync(join(workspace, ".recurse-data-1", "worktrees", "agent"), {
      recursive: true,
    });
    symlinkSync(data, stateEscape);
    expect(await scoped("edit", join(stateEscape, "conversation.json"))).toBe(
      false,
    );
  });

  test("reviews a dangling symlink rather than treating it as a new file", async () => {
    symlinkSync(join(outside, "missing"), join(workspace, "dangling"));
    expect(await scoped("write", "dangling")).toBe(false);
    expect(await scoped("write", "dangling/child")).toBe(false);
  });

  test("allows exact managed checkout subtrees but reviews other Recurse state", async () => {
    expect(
      await scoped("edit", ".recurse-data-1/worktrees/agent/src/file.ts"),
    ).toBe(true);
    expect(await scoped("write", ".recurse-data-1/repo/src/file.ts")).toBe(
      true,
    );
    expect(
      await scoped("edit", ".recurse-data-1/conversations/agent.json"),
    ).toBe(false);
    expect(
      await scoped("write", ".recurse-data-1/agent_attachments/blob"),
    ).toBe(false);
    expect(await scoped("write", ".recurse-data-1/repo-evil/file")).toBe(false);
  });

  test("protects an exact custom Recurse data root, including under /tmp", async () => {
    const customState = join(workspace, "state");
    mkdirSync(join(customState, "conversations"), { recursive: true });
    mkdirSync(join(customState, "repo", "src"), { recursive: true });
    mkdirSync(join(customState, "worktrees", "agent", "src"), {
      recursive: true,
    });
    const customEnv = {
      ...env,
      CHAT_DATA_DIR: customState,
    } as NodeJS.ProcessEnv;
    expect(
      await scoped(
        "edit",
        "state/conversations/agent.json",
        workspace,
        customEnv,
      ),
    ).toBe(false);
    expect(
      await scoped("write", "state/attachments/blob", workspace, customEnv),
    ).toBe(false);
    expect(
      await scoped("write", "state/repo/src/file.ts", workspace, customEnv),
    ).toBe(true);
    expect(
      await scoped(
        "edit",
        "state/worktrees/agent/src/file.ts",
        workspace,
        customEnv,
      ),
    ).toBe(true);
    expect(await scoped("write", "state-evil/file", workspace, customEnv)).toBe(
      true,
    );

    const tmpState = mkdtempSync("/tmp/pi-safety-state-");
    try {
      mkdirSync(join(tmpState, "conversations"));
      mkdirSync(join(tmpState, "worktrees", "agent"), { recursive: true });
      const tmpEnv = { ...env, CHAT_DATA_DIR: tmpState } as NodeJS.ProcessEnv;
      expect(
        await scoped(
          "edit",
          join(tmpState, "conversations", "agent.json"),
          workspace,
          tmpEnv,
        ),
      ).toBe(false);
      expect(
        await scoped(
          "edit",
          join(tmpState, "worktrees", "agent", "file.ts"),
          workspace,
          tmpEnv,
        ),
      ).toBe(true);
    } finally {
      rmSync(tmpState, { recursive: true, force: true });
    }
  });

  test("reviews git internals and credential dotfiles everywhere", async () => {
    for (const path of [
      ".git/config",
      "src/.env",
      "src/.env.local",
      "src/.envrc",
      "src/.netrc",
      ".recurse-data-1/worktrees/agent/.git/config",
      ".recurse-data-1/worktrees/agent/src/.env.production",
    ])
      expect(await scoped("edit", path)).toBe(false);
  });

  test("fails closed without a valid runner-provided workspace root", async () => {
    expect(await scoped("write", "src/existing.ts", workspace, {})).toBe(false);
    expect(await scoped("write", "/tmp/file", workspace, {})).toBe(false);
    expect(
      await scoped("write", "/tmp/file", workspace, {
        [WORKSPACE_ROOT_ENV]: join(base, "missing"),
      }),
    ).toBe(false);
    expect(
      await scoped("write", "src/existing.ts", workspace, {
        ...env,
        CHAT_DATA_DIR: join(base, "missing-state"),
      }),
    ).toBe(false);
  });

  test("never bypasses bash or unknown/non-static tool inputs", async () => {
    expect(await scoped("bash", "src/existing.ts")).toBe(false);
    const scope = await loadTrustedPathScope(env);
    expect(allowedByPathScope("write", { path: 123 }, workspace, scope)).toBe(
      false,
    );
    expect(allowedByPathScope("write", {}, workspace, scope)).toBe(false);
  });

  // Feature: #3694 MCP configuration writes and their links reach the full reviewer
  test("never fast-paths MCP configuration or its links", async () => {
    const config = join(workspace, "pi-agent");
    mkdirSync(config);
    const scope = await loadTrustedPathScope(env, config);
    const allowed = (path: string) =>
      allowedByPathScope("write", { path }, workspace, scope);
    const mcp = join(config, "mcp.json");
    expect(allowed(join(config, "ordinary.json"))).toBe(true);
    expect(allowed(mcp)).toBe(false);
    expect(allowed(`@${mcp}`)).toBe(false);
    expect(protectedFileTarget(config, workspace, "pi-agent/mcp.json")).toBe(
      mcp,
    );
    const target = join(workspace, "mcp-target.json");
    symlinkSync(target, mcp);
    expect(allowed(target)).toBe(false);
    for (const alias of ["@settings", "my\u3000settings"]) {
      symlinkSync(config, join(workspace, alias));
      const path = `${alias}/mcp.json`;
      expect(allowed(path)).toBe(false);
      expect(allowedByPathScope("edit", { path }, workspace, scope)).toBe(
        false,
      );
      expect(protectedFileTarget(config, workspace, path)).toBe(mcp);
    }
    expect(allowed(join(config, "unrelated.json"))).toBe(true);
    writeFileSync(target, "{}");
    expect(allowed(target)).toBe(false);
    const hardLink = join(config, "mcp-hard-link.json");
    linkSync(target, hardLink);
    expect(allowed(hardLink)).toBe(false);
    const data = join(base, "permissions-state");
    mkdirSync(join(data, "config"), { recursive: true });
    const permissions = join(data, "config", "permissions.json");
    writeFileSync(permissions, "{}");
    const linked = join(workspace, "permissions-link.json");
    linkSync(permissions, linked);
    const dataScope = await loadTrustedPathScope(
      { ...env, CHAT_DATA_DIR: data } as NodeJS.ProcessEnv,
      config,
    );
    expect(
      allowedByPathScope("write", { path: linked }, workspace, dataScope),
    ).toBe(false);
    expect(
      protectedFileTarget(config, workspace, "permissions-link.json", data),
    ).toBe(permissions);
  });

  test("never fast-paths hook files: global ones, links into their directory, or agents' local ones", async () => {
    const config = join(workspace, "hook-agent");
    const hooks = join(config, "hooks");
    mkdirSync(config);
    const scope = await loadTrustedPathScope(env, config);
    const allowed = (path: string) =>
      allowedByPathScope("write", { path }, workspace, scope);
    expect(allowed(join(hooks, "gate.ts"))).toBe(false);
    expect(allowed(join(config, "hooks-notes.ts"))).toBe(true);
    expect(
      protectedFileTarget(config, workspace, "hook-agent/hooks/gate.ts"),
    ).toBe(hooks);
    mkdirSync(hooks);
    const alias = join(workspace, "hook-alias");
    symlinkSync(hooks, alias);
    expect(allowed(join(alias, "gate.ts"))).toBe(false);
    const gate = join(hooks, "agents", "a1", "gate.ts");
    mkdirSync(dirname(gate), { recursive: true });
    writeFileSync(gate, "export {};\n");
    const hardLink = join(workspace, "gate-copy.ts");
    linkSync(gate, hardLink);
    expect(allowed(hardLink)).toBe(false);
    expect(protectedFileTarget(config, workspace, "gate-copy.ts")).toBe(hooks);
    const state = join(workspace, "hook-state");
    mkdirSync(join(state, "hooks", "agents", "other"), { recursive: true });
    expect(
      await scoped(
        "write",
        "hook-state/hooks/agents/other/gate.ts",
        workspace,
        {
          ...env,
          CHAT_DATA_DIR: state,
        } as NodeJS.ProcessEnv,
      ),
    ).toBe(false);
  });
});
