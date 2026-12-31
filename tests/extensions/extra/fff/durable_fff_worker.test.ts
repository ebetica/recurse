import { readFileSync } from "node:fs";
import { expect, jest, test } from "bun:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { RemoteProcess } from "@earendil-works/pi-env";
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  symlink,
  readdir,
  readFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FffWorker } from "../../../../src/extensions/plugins/search/fff_worker.ts";
import { usableCpus } from "../../../../src/extensions/plugins/search/usable_cpus.ts";
import { MAX_SEARCH_CPUS } from "../../../../src/extensions/plugins/search/child_bounds.ts";
import { recordMessage } from "../../../../src/observability/runtime_logging.ts";
import {
  fauxHost,
  idle,
  until,
} from "../../../backend/fixtures/durable_host/host.ts";

import { findFiles } from "../../../../src/web/explorer";

function searchHost(root: string) {
  const agent = fauxHost(root);
  let current = 0;
  agent.host.deps.log = (event, fields) => {
    if (event !== "plugin" || fields.plugin !== "search") return;
    const message = String(fields.text);
    const prefix = "file_search_usage: ";
    if (message.startsWith(prefix))
      current = JSON.parse(message.slice(prefix.length)).pid;
  };
  return {
    ...agent,
    pid: async (previous = 0) => {
      await until(() => current !== 0 && current !== previous);
      return current;
    },
  };
}

const repo = fileURLToPath(new URL("../../../..", import.meta.url));
const ctx = (cwd: string) => ({ cwd }) as ExtensionToolContext;
const flags = (root: string, key: string) => ({
  "fff-frecency-db": path.join(root, `f-${key}`),
  "fff-history-db": path.join(root, `h-${key}`),
});
const clock = jest as unknown as {
  useFakeTimers(): void;
  advanceTimersByTime(ms: number): void;
  useRealTimers(): void;
};
const threadOf = (service: FffWorker) =>
  (service as unknown as { child: RemoteProcess }).child;

async function fixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "fff-worker-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// Feature: #2259 search worker retains supplied pi-fff Settings environment
test("worker reads pi-fff Settings from the supplied tool environment", () =>
  fixture(async (root) => {
    const home = path.join(root, "home");
    const agentDir = path.join(root, "agent");
    await mkdir(home);
    await mkdir(agentDir);
    await writeFile(
      path.join(agentDir, "pi-fff.json"),
      JSON.stringify({ followSymlinks: "invalid" }),
    );
    const service = new FffWorker({
      HOME: home,
      PI_CODING_AGENT_DIR: agentDir,
    });
    try {
      await expect(service.open(home, flags(root, "env"))).rejects.toThrow(
        '\"followSymlinks\" must be a boolean',
      );
    } finally {
      await service.close();
    }
  }));

test("warm and lazy host search Workers retain the host's pi-fff Settings", () =>
  fixture(async (root) => {
    const prior = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = root;
    await writeFile(
      path.join(root, "pi-fff.json"),
      JSON.stringify({ followSymlinks: "invalid" }),
    );
    try {
      for (const warm of [false, true]) {
        const { host, pid } = searchHost(
          path.join(root, warm ? "warm" : "lazy"),
        );
        try {
          if (warm) {
            await host.agentPlugins();
            await pid();
          }
          await host.open("c1");
          const plugins = await (await host.agentPlugins()).list();
          expect(
            plugins.find(({ name }) => name === "search")?.error,
          ).toContain('"followSymlinks" must be a boolean');
        } finally {
          await host.close();
        }
      }
    } finally {
      if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prior;
    }
  }));

test(
  "abort/connection close keep the other conversation usable; shutdown joins the child",
  () =>
    fixture(async (root) => {
      const other = path.join(root, "other");
      await mkdir(other);
      await writeFile(path.join(root, "first.txt"), "first needle\n");
      await writeFile(path.join(other, "second.txt"), "second needle\n");
      await writeFile(path.join(other, "third.txt"), "third\n");
      const service = new FffWorker();
      try {
        const first = await service.open(root, flags(root, "first"));
        const second = await service.open(other, flags(root, "second"));
        const thread = threadOf(service);
        const grep = first.definitions.find((tool) => tool.name === "grep")!;
        const controller = new AbortController();
        const cancelled = grep.execute(
          "abort",
          { pattern: "needle" },
          controller.signal,
          undefined,
          ctx(root),
        );
        controller.abort();
        await expect(cancelled).rejects.toThrow("Operation aborted");
        await first.close();
        await expect(
          grep.execute(
            "closed",
            { pattern: "needle" },
            undefined,
            undefined,
            ctx(root),
          ),
        ).rejects.toThrow("Search connection closed");
        const result = await second.definitions
          .find((tool) => tool.name === "grep")!
          .execute(
            "still-live",
            { pattern: "needle" },
            undefined,
            undefined,
            ctx(other),
          );
        expect(result.content).toEqual([
          { type: "text", text: "second.txt\n 1: second needle" },
        ]);
        expect(threadOf(service)).toBe(thread);
        const slow = await service.open(root, flags(root, "slow"));
        const list = async (cursor?: string) =>
          JSON.stringify(
            (
              await second.definitions
                .find((tool) => tool.name === "find")!
                .execute(
                  "page",
                  { pattern: "txt", limit: 1, cursor },
                  undefined,
                  undefined,
                  ctx(other),
                )
            ).content,
          );
        const cursorOf = (page: string) =>
          /cursor=\\?"([^"\\]+)/.exec(page)![1]!;
        const cursor = cursorOf(await list());
        expect(await list(cursor)).not.toBe(await list());
        const search = (
          bundle: typeof slow,
          cwd: string,
          signal?: AbortSignal,
        ) =>
          bundle.definitions
            .find((tool) => tool.name === "grep")!
            .execute(
              "slow",
              { pattern: "needle" },
              signal,
              undefined,
              ctx(cwd),
            );
        process.kill(-thread.pid, "SIGSTOP");
        clock.useFakeTimers();
        const long = search(slow, root);
        clock.advanceTimersByTime(1900);
        const quick = search(second, other);
        clock.advanceTimersByTime(1900);
        clock.useRealTimers();
        process.kill(-thread.pid, "SIGCONT");
        await Promise.all([long, quick]);
        expect(await list(cursor)).toContain("txt");
        expect(threadOf(service)).toBe(thread);
        process.kill(-thread.pid, "SIGSTOP");
        const held = search(slow, root);
        expect((await search(second, other)).content).toEqual([
          { type: "text", text: "second.txt\n 1: second needle" },
        ]);
        expect(threadOf(service).pid).not.toBe(thread.pid);
        expect(cursorOf(await list())).not.toBe(cursor);
        await expect(list(cursor)).rejects.toThrow("search again");
        process.kill(-thread.pid, "SIGCONT");
        expect(JSON.stringify((await held).content)).toContain("first needle");
        await thread.exited;
        expect(() => process.kill(-thread.pid, 0)).toThrow();
        await search(slow, root);
        const { pid } = threadOf(service);
        process.kill(-pid, "SIGSTOP");
        const killed = search(slow, root);
        await slow.hold(killed);
        const neighbour = search(second, other);
        process.kill(-pid, "SIGTERM");
        process.kill(-pid, "SIGCONT");
        await expect(killed).rejects.toThrow("File search crashed; retry");
        expect((await neighbour).content).toEqual([
          { type: "text", text: "second.txt\n 1: second needle" },
        ]);
        await slow.close();
        const stuck = await service.open(root, flags(root, "stuck"));
        const shared = threadOf(service);
        process.kill(-shared.pid, "SIGSTOP");
        const stop = new AbortController();
        const stopped = search(stuck, root, stop.signal);
        stop.abort();
        await expect(stopped).rejects.toThrow("Operation aborted");
        await stuck.close();
        expect(threadOf(service)).toBe(shared);
        expect((await search(second, other)).content).toEqual([
          { type: "text", text: "second.txt\n 1: second needle" },
        ]);
        expect(threadOf(service)).not.toBe(shared);
        const current = threadOf(service);
        let settled = false;
        const pending = second.definitions
          .find((tool) => tool.name === "grep")!
          .execute(
            "drain",
            { pattern: "needle" },
            undefined,
            undefined,
            ctx(other),
          )
          .then(
            () => {
              settled = true;
            },
            () => {
              settled = true;
            },
          );
        let exits = 0;
        let settledAtExit = false;
        void current.exited.then(() => {
          exits++;
          settledAtExit = settled;
        });
        await service.close();
        await pending;
        await second.close();
        expect(settledAtExit).toBe(true);
        expect(exits).toBe(1);
        expect(() => process.kill(-current.pid, 0)).toThrow();
        expect(() => process.kill(-shared.pid, 0)).toThrow();
        await expect(service.open(root, flags(root, "late"))).rejects.toThrow(
          "Search worker closed",
        );
      } finally {
        await service.close();
      }
    }),
  60000,
);

// Feature: #4390 a slow search continues as a background shell the agent can wait for and stop.
test("a search past the foreground window backgrounds, notifies, stops and survives a restart", () =>
  fixture(async (root) => {
    const { host, faux, records, work, pid: searchPid } = searchHost(root);
    host.deps.shellConfig = { foregroundWaitMs: 300, killGraceMs: 100 };
    records.side = { id: "side", side_of: "c1", backend: "durable" };
    await writeFile(path.join(work, "first.txt"), "first needle\n");
    const call = (name: string, args: Record<string, string>) =>
      fauxAssistantMessage([fauxToolCall(name, args, { id: name })], {
        stopReason: "toolUse",
      });
    const grep = () => call("grep", { pattern: "needle", path: "*.txt" });
    const texts = async (current: typeof host, cid = "c1") =>
      (
        await (await current.open(cid)).conversation.context(context)
      ).entries.map((entry) => JSON.stringify(entry.model ?? ""));
    const has = (text: string, cid = "c1", current = host) =>
      until(async () =>
        (await texts(current, cid)).some((entry) => entry.includes(text)),
      );
    const freeze = async (previous = 0) => {
      await host.open("c1");
      await findFiles("c1", work, "first.txt", new AbortController().signal);
      const pid = await searchPid(previous);
      process.kill(-pid, "SIGSTOP");
      return pid;
    };
    const shell = async () => {
      await until(() => host.shells("c1").items.length === 1);
      return host.shells("c1").items[0]! as { id: string; command: string };
    };
    const searching = (current: typeof host, cid = "c1") =>
      until(
        async () =>
          (await current.live(cid))?.tools?.some(
            (tool) => tool.name === "grep",
          ) === true,
      );
    try {
      let pid = await freeze();
      faux.setResponses([
        grep(),
        call("wait", {}),
        fauxAssistantMessage("saw matches"),
      ]);
      await host.send("c1", "search", "r1");
      const { id, command } = await shell();
      expect(command).toBe("grep needle in *.txt");
      await has(`backgrounded as shell \`${id}\` (pid ${pid}, pgid ${pid})`);
      await until(() => faux.state.callCount === 2);
      process.kill(-pid, "SIGCONT");
      await has("saw matches");
      await until(idle(host));
      await has("A backgrounded shell reported");
      const notices = (await texts(host)).filter((text) =>
        text.includes(`Shell \`${id}\` (grep`),
      );
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain("exited 0");
      expect(notices[0]).toContain("first.txt\\n 1: first needle");
      expect(host.shells("c1").items).toEqual([]);

      process.kill(-pid, "SIGSTOP");
      faux.setResponses([
        grep(),
        fauxAssistantMessage("carried on"),
        fauxAssistantMessage("saw kill"),
      ]);
      await host.send("c1", "search again", "r2");
      await has("carried on");
      process.kill(-pid, "SIGTERM");
      process.kill(-pid, "SIGCONT");
      await has("saw kill");
      await has("killed by SIGTERM");
      await until(idle(host));

      pid = await freeze(pid);
      faux.setResponses([
        call("codemode", {
          code: "return await tools.grep({pattern:'needle'})",
        }),
        fauxAssistantMessage("script started"),
        fauxAssistantMessage("script finished"),
      ]);
      await host.send("c1", "script", "r3");
      await has("script started");
      expect((await shell()).command).toStartWith("codemode:");
      process.kill(-pid, "SIGCONT");
      await has("script finished");
      expect((await texts(host)).at(-2)).toContain("1: first needle");
      await until(idle(host));

      process.kill(-pid, "SIGSTOP");
      faux.setResponses([grep()]);
      await host.send("side", "side search", "r4");
      await searching(host, "side");
      faux.setResponses([
        grep(),
        fauxAssistantMessage("main carried on"),
        fauxAssistantMessage("saw both"),
        fauxAssistantMessage("saw both"),
      ]);
      await host.send("c1", "main search", "r5");
      await has("main carried on");
      await shell();
      process.kill(-pid, "SIGCONT");
      await has("saw both");
      await has("saw both", "side");
      expect((await texts(host, "side")).at(-2)).toContain("1: first needle");
      await until(() => host.runningCount() === 0);

      process.kill(-pid, "SIGSTOP");
      faux.setResponses([grep(), fauxAssistantMessage("left to be stopped")]);
      await host.send("c1", "search once more", "r6");
      await has("left to be stopped");
      await shell();
      await until(idle(host));
      await host.stopProcesses("c1");
      await until(() => host.shells("c1").items.length === 0);
      process.kill(-pid, "SIGCONT");
      await until(() => {
        try {
          process.kill(-pid, 0);
          return false;
        } catch {
          return true;
        }
      });

      pid = await freeze(pid);
      faux.setResponses([grep(), fauxAssistantMessage("left running")]);
      await host.send("c1", "search a last time", "r7");
      await has("left running");
      await shell();
      await until(idle(host));
    } finally {
      await host.close();
    }
    const restarted = searchHost(root);
    restarted.host.deps.shellConfig = { foregroundWaitMs: 60_000 };
    restarted.faux.setResponses([fauxAssistantMessage("saw restart")]);
    try {
      await restarted.host.openLive();
      await has("saw restart", "c1", restarted.host);
      await has(
        "was stopped because the server restarted",
        "c1",
        restarted.host,
      );
      await until(idle(restarted.host));
      const pid = await restarted.pid();
      process.kill(-pid, "SIGSTOP");
      restarted.faux.setResponses([grep(), fauxAssistantMessage("not asked")]);
      await restarted.host.send("c1", "search until stopped", "r8");
      await searching(restarted.host);
      expect(await restarted.host.stop("c1")).toBe(true);
      await until(idle(restarted.host));
      process.kill(-pid, "SIGCONT");
      expect(restarted.host.shells("c1").items).toEqual([]);
      expect((await texts(restarted.host)).join()).not.toContain("not asked");

      process.kill(-pid, "SIGSTOP");
      restarted.faux.setResponses([grep()]);
      await restarted.host.send("c1", "search across a restart", "r9");
      await searching(restarted.host);
    } finally {
      await restarted.host.close();
    }
    const resumed = fauxHost(root);
    resumed.faux.setResponses([fauxAssistantMessage("turn resumed")]);
    try {
      await resumed.host.openLive();
      await has("turn resumed", "c1", resumed.host);
    } finally {
      await resumed.host.close();
    }
  }));

// Regression: #3025 filesystem churn must not wake idle native search indexes.
test.skipIf(process.platform !== "linux")(
  "idle indexes do no background work during file churn",
  () =>
    fixture(async (root) => {
      const service = new FffWorker();
      const snapshot = async () => {
        const tasks = await Promise.all(
          (await readdir(`/proc/${threadOf(service).pid}/task`)).map(
            async (tid) => {
              try {
                const name = (
                  await readFile(
                    `/proc/${threadOf(service).pid}/task/${tid}/comm`,
                    "utf8",
                  )
                ).trim();
                const fields = (
                  await readFile(
                    `/proc/${threadOf(service).pid}/task/${tid}/stat`,
                    "utf8",
                  )
                )
                  .split(") ")[1]!
                  .split(" ");
                return {
                  name,
                  state: fields[0],
                  ticks: Number(fields[11]) + Number(fields[12]),
                };
              } catch {
                return undefined;
              }
            },
          ),
        );
        return tasks.filter((task) => task?.name.startsWith("fff-"));
      };
      try {
        await writeFile(path.join(root, "first.txt"), "first needle\n");
        const bundles = await Promise.all(
          ["one", "two", "three"].map((key) =>
            service.open(root, flags(root, key)),
          ),
        );
        const searches = bundles.map(
          (bundle) => bundle.definitions.find((tool) => tool.name === "find")!,
        );
        const search = (index: number) =>
          searches[index]!.execute(
            "refresh",
            { pattern: "*.txt" },
            undefined,
            undefined,
            ctx(root),
          );
        for (let i = 0; i < searches.length; i++) {
          expect((await search(i)).details).toMatchObject({ totalMatched: 1 });
        }
        let before = await snapshot();
        await until(async () => {
          before = await snapshot();
          return before.every((task) => task?.state === "S");
        });
        expect(before.some((task) => task?.name.startsWith("fff-bg-"))).toBe(
          true,
        );
        expect(before.filter((task) => task?.name.includes("watcher"))).toEqual(
          [],
        );
        for (let i = 0; i < 100; i++) {
          await writeFile(path.join(root, `new-${i}.txt`), "new needle\n");
          await writeFile(path.join(root, ".gitignore"), `absent-${i}\n`);
        }
        await service.warm();
        const after = await snapshot();
        expect(
          after.filter((task) => task?.name.startsWith("fff-bg-")),
        ).toEqual(before.filter((task) => task?.name.startsWith("fff-bg-")));
        for (let i = 0; i < searches.length; i++) {
          expect((await search(i)).details).toMatchObject({ totalMatched: 1 });
        }
      } finally {
        await service.close();
      }
    }),
  60000,
);

// Regression: #3401 idle conversations must not retain an unbounded number of indexes.
test.skipIf(process.platform !== "linux")(
  "idle index retention is bounded across conversations and evicted tools reopen",
  () =>
    fixture(async (root) => {
      const service = new FffWorker();
      const bundles: Awaited<ReturnType<FffWorker["open"]>>[] = [];
      const roots: string[] = [];
      const search = (index: number) =>
        bundles[index]!.definitions.find(
          (tool) => tool.name === "find",
        )!.execute(
          "retention",
          { pattern: "*.txt" },
          undefined,
          undefined,
          ctx(roots[index]!),
        );
      const retained = async () =>
        (await readFile(`/proc/${threadOf(service).pid}/maps`, "utf8"))
          .split("\n")
          .filter((line) => line.includes(root) && line.endsWith("/data.mdb"))
          .map((line) => line.slice(line.indexOf(root)));
      try {
        for (let index = 0; index < 12; index++) {
          const cwd = path.join(root, `workspace-${index}`);
          await mkdir(cwd);
          await writeFile(path.join(cwd, "first.txt"), "needle\n");
          roots.push(cwd);
          bundles.push(await service.open(cwd, flags(root, String(index))));
          expect((await search(index)).details).toMatchObject({
            totalFiles: 1,
          });
        }
        expect(await retained()).toHaveLength(16);
        expect(await retained()).not.toContain(path.join(root, "f-0/data.mdb"));
        expect(await retained()).toContain(path.join(root, "f-11/data.mdb"));
        await writeFile(path.join(roots[0]!, "second.txt"), "needle\n");
        expect((await search(0)).details).toMatchObject({ totalFiles: 2 });
        expect(await retained()).toHaveLength(16);
        expect(await retained()).toContain(path.join(root, "f-0/data.mdb"));
        const results = await Promise.all(
          roots.map((_, index) => search(index)),
        );
        expect(results.map((result) => result.details)).toEqual(
          roots.map((_, index) =>
            expect.objectContaining({ totalFiles: index === 0 ? 2 : 1 }),
          ),
        );
        expect(await retained()).toHaveLength(16);
        await Promise.all(bundles.map((bundle) => bundle.close()));
        expect(await retained()).toEqual([]);
      } finally {
        await service.close();
      }
    }),
);

// Regression: #3036 repeated searches must reuse indexes instead of rescanning.
test("main and external grep indexes reuse snapshots until the refresh interval", () =>
  fixture(async (root) => {
    const workspace = path.join(root, "workspace");
    const external = path.join(root, "external");
    await mkdir(workspace);
    await mkdir(external);
    await writeFile(path.join(workspace, "first.txt"), "needle\n");
    await writeFile(path.join(external, "first.txt"), "needle\n");
    const service = new FffWorker();
    try {
      const bundle = await service.open(workspace, {
        ...flags(root, "refresh"),
        "fff-refresh-interval-ms": "2000",
      });
      const grep = bundle.definitions.find((tool) => tool.name === "grep")!;
      const search = (target?: string) =>
        grep.execute(
          "refresh",
          { pattern: "needle", ...(target ? { path: target } : {}) },
          undefined,
          undefined,
          ctx(workspace),
        );
      expect((await search()).details).toMatchObject({ totalMatched: 1 });
      expect((await search(external)).details).toMatchObject({
        totalMatched: 1,
      });
      await writeFile(path.join(workspace, "new.txt"), "needle\n");
      await writeFile(path.join(external, "new.txt"), "needle\n");
      for (let i = 0; i < 3; i++) {
        expect((await search()).details).toMatchObject({ totalMatched: 1 });
        expect((await search(external)).details).toMatchObject({
          totalMatched: 1,
        });
      }
      await until(
        async () =>
          ((await search()).details as { totalMatched: number })
            .totalMatched === 2 &&
          ((await search(external)).details as { totalMatched: number })
            .totalMatched === 2,
      );
    } finally {
      await service.close();
    }
  }));

// Regression: #2756 external searches must not reuse a broader auxiliary root.
test("external searches keep exact roots and reject missing paths", () =>
  fixture(async (root) => {
    const workspace = path.join(root, "workspace");
    const external = path.join(root, "external");
    const child = path.join(external, "child");
    await mkdir(workspace);
    await mkdir(child, { recursive: true });
    await writeFile(path.join(external, "parent.txt"), "parent needle\n");
    await writeFile(path.join(child, "child.txt"), "child needle\n");
    const service = new FffWorker();
    try {
      const bundle = await service.open(workspace, flags(root, "external"));
      const find = bundle.definitions.find((tool) => tool.name === "find")!;
      const search = (target: string) =>
        find.execute(
          "external",
          { pattern: "*.txt", path: target },
          undefined,
          undefined,
          ctx(workspace),
        );
      expect((await search(external)).details).toMatchObject({ totalFiles: 2 });
      expect((await search(child)).details).toMatchObject({ totalFiles: 1 });
      await writeFile(path.join(child, "new.txt"), "new needle\n");
      expect((await search(child)).details).toMatchObject({ totalFiles: 1 });
      let missingError: unknown;
      try {
        await search(path.join(root, "missing"));
      } catch (error) {
        missingError = error;
      }
      expect(String(missingError)).toContain("FFF search path does not exist");
    } finally {
      await service.close();
    }
  }));

// Regression: #2834 a file path in $HOME indexed the whole home tree.
test("external searches refuse files and roots covering $HOME", () =>
  fixture(async (root) => {
    const workspace = path.join(root, "workspace");
    await mkdir(workspace);
    await writeFile(path.join(root, "notes.md"), "needle\n");
    const service = new FffWorker();
    try {
      const bundle = await service.open(workspace, flags(root, "refuse"));
      const grep = bundle.definitions.find((tool) => tool.name === "grep")!;
      const refusal = (target: string) =>
        grep
          .execute(
            "refuse",
            { pattern: "needle", path: target },
            undefined,
            undefined,
            ctx(workspace),
          )
          .then(
            () => "",
            (error: Error) => error.message,
          );
      expect(await refusal("~")).toContain("contains $HOME");
      expect(await refusal(path.dirname(os.homedir()))).toContain(
        "contains $HOME",
      );
      expect(await refusal(path.join(root, "notes.md"))).toContain(
        "is a file outside the workspace",
      );
    } finally {
      await service.close();
    }
  }));

// Regression: #3054 grep after an in-place file shrink raised SIGBUS.
test.skipIf(process.platform !== "linux")(
  "grep never maps file contents, so in-place truncation cannot crash the host",
  () =>
    fixture(async (root) => {
      const workspace = path.join(root, "workspace");
      await mkdir(workspace);
      const cached = path.join(workspace, "cached.ts");
      await writeFile(cached, "// filler\n".repeat(1200) + "needle\n");
      await writeFile(
        path.join(workspace, "large.ts"),
        "// filler\n".repeat(30_000) + "needle\n",
      );
      const child = Bun.spawn(
        [
          process.execPath,
          "--eval",
          `import { readFileSync, writeFileSync } from "node:fs";
           import { FffWorker } from ${JSON.stringify(path.join(repo, "src/extensions/plugins/search/fff_worker.ts"))};
           const workspace = ${JSON.stringify(workspace)};
           const service = new FffWorker();
           try {
             const bundle = await service.open(workspace, ${JSON.stringify(flags(root, "truncate"))});
             const grep = () => bundle.definitions.find(tool => tool.name === "grep").execute(
               "truncate", { pattern: "needle" }, undefined, undefined, { cwd: workspace },
             );
             const first = (await grep()).content;
             const mapped = readFileSync("/proc/" + service.child.pid + "/maps", "utf8").split("\\n").filter(line => line.includes(workspace));
             writeFileSync(${JSON.stringify(cached)}, "needle\\n");
             const second = (await grep()).content;
             console.log(JSON.stringify({ first, mapped, second }));
           } finally {
             await service.close();
           }`,
        ],
        { env: process.env, stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, stderr, exit] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
      const result = JSON.parse(stdout);
      expect(result.first).toEqual([
        { type: "text", text: "cached.ts\n 1201: needle" },
      ]);
      expect(result.mapped).toEqual([]);
      expect(result.second).toHaveLength(1);
    }),
);

// Regression: #2834 symlink aliases must not bypass external home/root refusal.
test.each([
  ["symlink to home", "home-alias", "home", true],
  ["real target of symlink HOME", "home", "home-alias", true],
  ["symlink to filesystem root", "root-alias", "home", true],
  ["symlink to legitimate home subdirectory", "repo-alias", "home", false],
])("external search handles %s", (_name, target, home, refused) =>
  fixture(async (root) => {
    const workspace = path.join(root, "workspace");
    const directory = path.join(root, "home", "src", "repo");
    await mkdir(workspace);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "notes.txt"), "symlink needle\n");
    await symlink(path.join(root, "home"), path.join(root, "home-alias"));
    await symlink(directory, path.join(root, "repo-alias"));
    await symlink(path.parse(root).root, path.join(root, "root-alias"));
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `import { FffWorker } from ${JSON.stringify(path.join(repo, "src/extensions/plugins/search/fff_worker.ts"))};
         const service = new FffWorker();
         try {
           const bundle = await service.open(${JSON.stringify(workspace)}, ${JSON.stringify(flags(root, "symlink"))});
           try {
             const result = await bundle.definitions.find(tool => tool.name === "grep").execute(
               "symlink", { pattern: "symlink needle", path: ${JSON.stringify(path.join(root, target))} },
               undefined, undefined, { cwd: ${JSON.stringify(workspace)} },
             );
             console.log(JSON.stringify(result));
           } catch (error) {
             console.log(JSON.stringify({ error: error.message }));
           }
         } finally {
           await service.close();
         }`,
      ],
      {
        env: {
          ...process.env,
          HOME: path.join(root, home),
          PI_CODING_AGENT_DIR: root,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
    const result = JSON.parse(stdout);
    if (refused)
      expect(result).toMatchObject({
        error: expect.stringContaining("contains $HOME"),
      });
    else {
      expect(result.details).toMatchObject({ totalMatched: 1 });
      expect(result.content).toEqual([
        { type: "text", text: "notes.txt\n 1: symlink needle" },
      ]);
    }
  }),
);

// Regression: #3058 native crashes must not kill the host; #3858 core dumps must not delay recovery.
test(
  "SIGBUS rejects pending search; the host survives and the same connection restarts",
  () =>
    fixture(async (root) => {
      await writeFile(path.join(root, "first.txt"), "first needle\n");
      const service = new FffWorker();
      try {
        const bundle = await service.open(root, flags(root, "crash"));
        const child = threadOf(service);
        const stat = readFileSync(`/proc/${child.pid}/stat`, "utf8");
        const parent = stat.split(") ")[1]!.split(" ")[1];
        expect(readFileSync(`/proc/${parent}/cmdline`, "utf8")).toContain(
          "pi-env",
        );
        if (process.platform === "linux")
          expect(readFileSync(`/proc/${child.pid}/limits`, "utf8")).toMatch(
            /^Max core file size\s+0\s+0\s/m,
          );
        const grep = bundle.definitions.find((tool) => tool.name === "grep")!;
        process.kill(child.pid, "SIGSTOP");
        const search = () =>
          grep.execute(
            "crash",
            { pattern: "needle" },
            undefined,
            undefined,
            ctx(root),
          );
        const pending = Promise.allSettled([search(), search()]);
        await until(
          () =>
            (service as unknown as { waiting: Map<number, unknown> }).waiting
              .size === 2,
        );
        process.kill(child.pid, "SIGBUS");
        process.kill(child.pid, "SIGCONT");
        for (const result of await pending) {
          expect(result.status).toBe("rejected");
          if (result.status === "rejected")
            expect(result.reason.message).toBe("File search crashed; retry");
        }
        expect(await child.exited).toBe(128 + os.constants.signals.SIGBUS);
        const startupAbort = new AbortController();
        let startupResult: string | undefined;
        const startup = grep
          .execute(
            "cancel-startup",
            { pattern: "needle" },
            startupAbort.signal,
            undefined,
            ctx(root),
          )
          .then(
            () => {
              startupResult = "unexpected success";
            },
            (error: Error) => {
              startupResult = error.message;
            },
          );
        await until(() => ![undefined, child].includes(threadOf(service)));
        const replacement = threadOf(service);
        process.kill(replacement.pid, "SIGSTOP");
        try {
          startupAbort.abort();
          await until(() => startupResult !== undefined, 1000);
          expect(startupResult).toBe("Operation aborted");
          await startup;
          const reopenAbort = new AbortController();
          let cancelled: string | undefined;
          const reopening = grep
            .execute(
              "cancel-reopen",
              { pattern: "needle" },
              reopenAbort.signal,
              undefined,
              ctx(root),
            )
            .then(
              () => {
                cancelled = "unexpected success";
              },
              (error: Error) => {
                cancelled = error.message;
              },
            );
          await until(
            () =>
              (service as unknown as { waiting: Map<number, unknown> }).waiting
                .size === 1,
          );
          reopenAbort.abort();
          await until(() => cancelled !== undefined, 1000);
          expect(cancelled).toBe("Operation aborted");
          await reopening;
          expect(
            (service as unknown as { waiting: Map<number, unknown> }).waiting
              .size,
          ).toBe(1);
        } finally {
          process.kill(replacement.pid, "SIGCONT");
        }
        expect((await search()).content).toEqual([
          { type: "text", text: "first.txt\n 1: first needle" },
        ]);
        expect(threadOf(service).pid).not.toBe(child.pid);
        const restarted = threadOf(service);
        restarted.closeStdin();
        await restarted.exited;
        expect(() => process.kill(-restarted.pid, 0)).toThrow();
        expect((await search()).content).toEqual([
          { type: "text", text: "first.txt\n 1: first needle" },
        ]);
        const finalChild = threadOf(service);
        await service.close();
        expect(() => process.kill(-finalChild.pid, 0)).toThrow();
      } finally {
        await service.close();
      }
    }),
  60000,
);

test(
  "after warm(), the first open reuses the warmed child; close joins the child",
  () =>
    fixture(async (root) => {
      const service = new FffWorker();
      try {
        await service.warm();
        const warmed = threadOf(service);
        const bundle = await service.open(root, flags(root, "w"));
        await bundle.close();
        expect(threadOf(service)).toBe(warmed);
        await service.close();
        await warmed.exited;
        expect(() => process.kill(-warmed.pid, 0)).toThrow();
      } finally {
        await service.close();
      }
    }),
  60000,
);

test(
  "fresh full-tree misses run off the event loop (p99 <20ms, max <50ms)",
  () =>
    fixture(async (temp) => {
      const service = new FffWorker();
      const delays: number[] = [];
      let last = performance.now();
      const timer = setInterval(() => {
        const now = performance.now();
        delays.push(Math.max(0, now - last - 1));
        last = now;
      }, 1);
      const started = performance.now();
      try {
        for (let index = 0; index < 3; index++) {
          const bundle = await service.open(repo, flags(temp, String(index)));
          try {
            const result = await bundle.definitions
              .find((tool) => tool.name === "grep")!
              .execute(
                "miss",
                { pattern: "RecurseWorkerAbsent_" + "6a9d3e7f$", limit: 20 },
                undefined,
                undefined,
                ctx(repo),
              );
            expect(result.details).toMatchObject({ totalMatched: 0 });
            expect(
              (result.details as { totalFiles: number }).totalFiles,
            ).toBeGreaterThan(0);
          } finally {
            await bundle.close();
          }
        }
        await service.close();
        const sorted = delays.toSorted((a, b) => a - b);
        const p99 = sorted[Math.floor(sorted.length * 0.99)] ?? 0;
        const max = sorted.at(-1) ?? 0;
        console.log(
          `FFF full-tree misses: ${delays.length} timer samples, p99=${p99.toFixed(1)}ms, max=${max.toFixed(1)}ms, wall=${(performance.now() - started).toFixed(1)}ms`,
        );
      } finally {
        clearInterval(timer);
        await service.close();
      }
    }),
  60000,
);

// Regression: #4087 a search child on a shared host used every CPU and reread all files on each find.
test.skipIf(process.platform !== "linux")(
  "search child runs niced on few CPUs, reports usage, and repeat finds read no files",
  () =>
    fixture(async (root) => {
      const content = "text line\n".repeat(100 * 1024);
      for (let i = 0; i < 64; i++)
        await writeFile(path.join(root, `file-${i}.txt`), content);
      const logs: { event: string; fields: Record<string, unknown> }[] = [];
      const service = new FffWorker(process.env, (event, fields) => {
        recordMessage(event, fields);
        logs.push({ event, fields });
      });
      try {
        const bundle = await service.open(root, {
          ...flags(root, "bounds"),
          "fff-refresh-interval-ms": "1",
        });
        const find = bundle.definitions.find((tool) => tool.name === "find")!;
        const search = () =>
          find.execute(
            "bounds",
            { pattern: "*.txt", limit: 100 },
            undefined,
            undefined,
            ctx(root),
          );
        expect((await search()).details).toMatchObject({ totalMatched: 64 });
        const pid = threadOf(service).pid;
        const stat = await readFile(`/proc/${pid}/stat`, "utf8");
        expect(Number(stat.split(") ")[1]!.split(" ")[16])).toBe(
          Math.min(19, os.getPriority() + 10),
        );
        const names = await Promise.all(
          (await readdir(`/proc/${pid}/task`)).map((tid) =>
            readFile(`/proc/${pid}/task/${tid}/comm`, "utf8").catch(() => ""),
          ),
        );
        expect(
          names.filter((name) => name.startsWith("fff-search-")).length,
        ).toBeLessThanOrEqual(MAX_SEARCH_CPUS);
        expect(
          names.filter((name) => name.startsWith("fff-bg-")).length,
        ).toBeLessThanOrEqual(MAX_SEARCH_CPUS / 2);
        await until(() =>
          logs.some((log) => log.event === "file_search_usage"),
        );
        const usage = logs.find(
          (log) => log.event === "file_search_usage",
        )!.fields;
        expect(usage.cpus as number).toBeLessThanOrEqual(await usableCpus());
        expect(usage).toMatchObject({
          pid,
          cpu_ms: expect.any(Number),
          rss_bytes: expect.any(Number),
          threads: expect.any(Number),
          read_bytes: expect.any(Number),
          indexed_files: expect.any(Number),
          scan_ms: expect.any(Number),
        });
        const read = async () =>
          Number(
            (await readFile(`/proc/${pid}/io`, "utf8")).match(
              /^rchar:\s+(\d+)/m,
            )![1],
          );
        const quiet = async () => {
          let stable = 0;
          let last = await read();
          await until(async () => {
            const now = await read();
            stable = now === last ? stable + 1 : 0;
            last = now;
            return stable >= 20;
          }, 30_000);
          return last;
        };
        const before = await quiet();
        for (let i = 0; i < 3; i++)
          expect((await search()).details).toMatchObject({ totalMatched: 64 });
        expect((await quiet()) - before).toBeLessThan(content.length);
        await bundle.close();
      } finally {
        await service.close();
      }
    }),
  60000,
);
