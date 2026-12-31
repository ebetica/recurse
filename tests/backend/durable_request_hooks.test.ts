import { expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import { fauxHost, idle, until } from "./fixtures/durable_host/host";

test("RTK advisory rewriting follows safety and runs only the pinned binary; denial never reaches rewriting, an agent PATH rtk never runs, and missing/disabled RTK passes through", async () => {
  const root = await mkdtemp(join(tmpdir(), "durable-rtk-"));
  const pinned = `'${join(root, "rtk")}'`;
  const marker = join(root, "agent-rtk-ran");
  await mkdir(join(root, "agent"));
  await writeFile(
    join(root, "agent", "rtk"),
    `#!/bin/sh\ntouch '${marker}'\nprintf '%s' 'rtk git status --short'\nexit 3\n`,
    { mode: 0o700 },
  );
  const binary = join(root, "rtk");
  const ran = join(root, "rewritten");
  const invoked = join(root, "invoked");
  const executed = join(root, "executed");
  await writeFile(
    binary,
    `#!/bin/sh
if [ "$1" = rewrite ]; then
  printf '%s' "$2" > '${ran}'
  cat '${root}/reply'
  exit 3
fi
printf '%s' "$*" > '${invoked}'
`,
    { mode: 0o700 },
  );
  await Bun.write(join(root, ".recurse/.rtk-status"), `ready:test:${binary}`);
  const init = join(root, "init");
  await writeFile(init, `printf '%s' "$BASH_EXECUTION_STRING" > '${executed}'`);
  const { host, faux, records } = fauxHost(root, undefined, true);
  const base = host.deps.agentEnv;
  host.deps.agentEnv = async (conv, timing) => ({
    ...(await base(conv, timing)),
    PATH: `${join(root, "agent")}:${process.env.PATH}`,
    BASH_ENV: init,
    RTK_DISABLED: conv.id === "disabled" ? "1" : "0",
    ...(conv.id === "homeless" ? {} : { HOME: root }),
    ...(conv.id === "unmanaged" ? {} : { RECURSE_SRC: root }),
  });
  try {
    const plugins = await host.agentPlugins();
    const status = "git status --short; touch reviewed";
    const statusOut = `rtk ${status}`;
    const continued = "git status && printf ./old\\\n~";
    const quoted = "git status; echo 'a;rtk b'";
    for (const [mode, command, rtkOut, expected] of [
      ["rewrite", status, statusOut, `${pinned} ${status}`],
      ["multiline", status, `${statusOut}\nrtk ls`, status],
      [
        "continuation",
        continued,
        "rtk git status && printf ./old ~",
        continued,
      ],
      ["quoted", quoted, "rtk git status; echo 'a;rtk b'", quoted],
      [
        "head",
        "head -5 f",
        "rtk read f --max-lines 5",
        `${pinned} read f --max-lines 5`,
      ],
      [
        "continued-arg",
        "printf \\\ngit status",
        "printf \\\nrtk git status",
        "printf \\\ngit status",
      ],
      ["argument", "echo git status", "echo rtk git status", "echo git status"],
      [
        "ansi-c",
        "echo $'\\'; ls \\'; touch pwned #'",
        "echo $'\\'; rtk ls \\'; touch pwned #'",
        "echo $'\\'; ls \\'; touch pwned #'",
      ],
      [
        "expansion",
        "echo ${x:-a; ls }; touch pwned",
        "echo ${x:-a; rtk ls }; touch pwned",
        "echo ${x:-a; ls }; touch pwned",
      ],
      ["denied", status, statusOut, status],
      ["off", status, statusOut, status],
      ["disabled", status, statusOut, status],
      ["homeless", status, statusOut, status],
      ["unmanaged", status, statusOut, status],
      ["missing", status, statusOut, status],
    ] as const) {
      const denied = mode === "denied";
      if (mode === "off") await plugins.turn("rtk", false);
      if (mode === "missing") await rm(binary);
      for (const path of [ran, invoked, executed])
        await rm(path, { force: true });
      await writeFile(join(root, "reply"), rtkOut);
      const reviewed: string[] = [];
      const respond: FauxResponseFactory = (request) => {
        faux.appendResponses([respond]);
        const last = request.messages.at(-1)!;
        const text =
          typeof last.content === "string"
            ? last.content
            : last.content
                .map((part) => (part.type === "text" ? part.text : ""))
                .join("");
        const action = text.match(
          />>> PROPOSED ACTION START\n([\s\S]+?)\n>>> PROPOSED ACTION END/,
        )?.[1];
        if (action) {
          reviewed.push(JSON.parse(action).input.command);
          return fauxAssistantMessage(denied ? "DENY: denied fixture" : "OK");
        }
        return last.role === "toolResult"
          ? fauxAssistantMessage("done")
          : fauxAssistantMessage(fauxToolCall("bash", { command }), {
              stopReason: "toolUse",
            });
      };
      faux.setResponses([respond]);
      const id = ["disabled", "homeless", "unmanaged"].includes(mode)
        ? mode
        : "c1";
      if (id !== "c1") records[id] = { ...records.c1, id };
      await host.send(id, mode, mode);
      await until(idle(host));
      if (mode === "off") await plugins.turn("rtk", true);
      if (mode === "rewrite" || denied) expect(reviewed).toEqual([command]);
      if (
        [
          "denied",
          "off",
          "disabled",
          "homeless",
          "unmanaged",
          "missing",
        ].includes(mode)
      )
        expect(existsSync(ran)).toBe(false);
      else expect(await Bun.file(ran).text()).toBe(command);
      if (denied) expect(existsSync(executed)).toBe(false);
      else
        expect(
          (await Bun.file(executed).text()).endsWith("\n" + expected),
        ).toBe(true);
      if (mode === "rewrite" || mode === "head")
        expect(await Bun.file(invoked).text()).toBe(
          mode === "head" ? "read f --max-lines 5" : "git status --short",
        );
      else expect(existsSync(invoked)).toBe(false);
      expect(existsSync(marker)).toBe(false);
    }
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
});
