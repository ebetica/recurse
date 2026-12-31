import { afterAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  constants,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  type Conversation,
  type Harness,
  MemoryStorage,
  ToolTask,
  type ToolTaskInput,
  type ToolTaskCheckpoint,
} from "@earendil-works/pi-durable";
import {
  SHELL_TASK,
  stopConversationShells,
} from "../../../../src/extensions/core/shells/shells.ts";
import { REMINDERS } from "../../../../src/reminder_text.ts";
import {
  openShellHarness,
  text,
  userTexts,
} from "./fixtures/durable_harness.ts";
import {
  openWorkerSqliteStorage,
  SqliteWorker,
} from "../../../../src/agents/durable/sqlite_worker.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-bg-shell-durable-")));
const worker = new SqliteWorker();
afterAll(async () => {
  await worker.close();
  rmSync(root, { recursive: true, force: true });
});
let dirs = 0;
const config = () => ({
  logDir: join(root, `logs-${dirs++}`),
  foregroundWaitMs: 400,
  killGraceMs: 200,
  scheduleSeconds: [60],
});

function groupMembers(pgid: number): number[] {
  const members: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const raw = readFileSync(`/proc/${name}/stat`, "utf8");
      const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
      if (fields[0] !== "Z" && Number(fields[2]) === pgid)
        members.push(Number(name));
    } catch {}
  }
  return members;
}

async function until<T>(
  read: () => T | Promise<T>,
  what: string,
  ms = 15_000,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function run(
  conversation: Conversation,
  args: object,
  requestId: string,
) {
  const submission = await conversation.submit(
    { type: "input", content: `RUN ${JSON.stringify(args)}`, requestId },
    context,
  );
  const settled = await submission.wait(context);
  expect(settled.status).toBe("done");
  const result = (await conversation.context(context)).messages.findLast(
    (message) => message.role === "toolResult",
  );
  return (result?.content as Array<{ text: string }>)
    .map((block) => block.text)
    .join("");
}

async function waitToolActive(harness: Harness, conversation: Conversation) {
  await until(async () => {
    for (const { record } of (await harness.inspect(context)).tasks) {
      if (
        record.kind !== ToolTask.definition.name ||
        (record.state.checkpoint as ToolTaskCheckpoint).phase !== "execute"
      )
        continue;
      const input = record.input as ToolTaskInput;
      if (input.kind === "nested") continue;
      const page = await conversation.entries(
        { minEntryId: input.assistant, maxEntryId: input.assistant },
        1,
        undefined,
        context,
      );
      const message = page.items[0]?.model?.[0];
      if (
        message?.role === "assistant" &&
        message.content.some(
          (block) =>
            block.type === "toolCall" &&
            block.id === input.callId &&
            block.name === "wait",
        )
      )
        return true;
    }
    return false;
  }, "wait tool to become active");
}

async function finishedOutput(conversation: Conversation, result: string) {
  const id = /backgrounded as shell `([^`]+)`/.exec(result)?.[1];
  if (!id) return result;
  return until(
    async () =>
      (await userTexts(conversation)).find((text) =>
        text.startsWith(`Shell \`${id}\``),
      ),
    `shell ${id} to finish`,
  );
}

const pgidOf = (result: string) => Number(/pgid (\d+)/.exec(result)![1]);
const shellTasks = async (harness: Harness) =>
  (await harness.inspect(context)).tasks.filter(
    (task) => task.record.kind === SHELL_TASK,
  );

// Regression: #3800 a foreground command can be backgrounded when it outlives the foreground wait under load
test("shell hygiene preserves heredocs and quoted bytes through the fake provider", async () => {
  const exact =
    "python3 - <<'EOF'\nx = 1\n y = 2\nEOF\nbun run x 2>&1 | tail -20";
  const launched = join(root, "hygiene-launched-command");
  const startup = join(root, "hygiene-bash-startup");
  writeFileSync(
    startup,
    'printf \'%s\' "$BASH_EXECUTION_STRING" > "$HYGIENE_LAUNCHED"',
  );
  const { harness, conversation, shells } = await openShellHarness(
    new MemoryStorage(),
    {
      cwd: root,
      config: config(),
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: root,
        BASH_ENV: startup,
        HYGIENE_LAUNCHED: launched,
      },
    },
  );
  const payload = "begin  \t data  \n   end";
  const quoted = `'${payload}'`;
  const cases: Array<[string, string, string]> = [
    [
      `\t timeout 5 printf  '%s' ${quoted}  `,
      `\t printf  '%s' ${quoted}  `,
      payload,
    ],
    [`timeout 5 printf '%s' ${quoted}`, `printf '%s' ${quoted}`, payload],
    [
      `printf '%s' ${quoted}|tail -20 # keep  comment`,
      `printf '%s' ${quoted} # keep  comment`,
      payload,
    ],
    [`printf '%s' ${quoted} |& cat`, `printf '%s' ${quoted} | cat`, payload],
    [`printf '%s' ${quoted} 2>&1`, `printf '%s' ${quoted} `, payload],
    [`printf '%s' ${quoted} 1>&2`, `printf '%s' ${quoted} `, payload],
    [`printf '%s' ${quoted} >&1`, `printf '%s' ${quoted} `, payload],
    [`printf '%s' ${quoted} >&2`, `printf '%s' ${quoted} `, payload],
    [`timeout 5 printf '%s' "${payload}"`, `printf '%s' "${payload}"`, payload],
    [
      String.raw`timeout 5 printf '%s' $'begin\'  2>&1  |& end'`,
      String.raw`printf '%s' $'begin\'  2>&1  |& end'`,
      "begin'  2>&1  |& end",
    ],
    [
      'timeout 5 printf "%s" "$(printf \'%s\' "begin  2>&1  end")"',
      'timeout 5 printf "%s" "$(printf \'%s\' "begin  2>&1  end")"',
      "begin  2>&1  end",
    ],
    [
      String.raw`timeout 5 printf '%s' "$(printf '%s' $'begin\'  2>&1  end')"`,
      String.raw`timeout 5 printf '%s' "$(printf '%s' $'begin\'  2>&1  end')"`,
      "begin'  2>&1  end",
    ],
    [
      `printf '%s' "$(case x in x) printf '%s' "begin  2>&1  end";; esac)"`,
      `printf '%s' "$(case x in x) printf '%s' "begin  2>&1  end";; esac)"`,
      "begin  2>&1  end",
    ],
    [
      `printf '%s' "$(printf x # )\nprintf '%s' "begin  |&  end")"`,
      `printf '%s' "$(printf x # )\nprintf '%s' "begin  |&  end")"`,
      "xbegin  |&  end",
    ],
    [
      `timeout 5 printf '%s' "\`printf '%s' 'begin  2>&1  end'\`" 2>&1`,
      `timeout 5 printf '%s' "\`printf '%s' 'begin  2>&1  end'\`" 2>&1`,
      "begin  2>&1  end",
    ],
    [
      "timeout 5 printf '%s' \"${UNSET:-begin  2>&1  end}\" 2>&1",
      "timeout 5 printf '%s' \"${UNSET:-begin  2>&1  end}\" 2>&1",
      "begin  2>&1  end",
    ],
    [
      `timeout 5 cat <(printf '%s' ${quoted}) 2>&1`,
      `timeout 5 cat <(printf '%s' ${quoted}) 2>&1`,
      payload,
    ],
    [
      `timeout 5 printf '%s' ${quoted} > >(cat) 2>&1`,
      `timeout 5 printf '%s' ${quoted} > >(cat) 2>&1`,
      payload,
    ],
    [
      "cat <<'EOF' 2>&1\nbegin  \t data  \n  2>&1 |& end\nEOF",
      "cat <<'EOF' 2>&1\nbegin  \t data  \n  2>&1 |& end\nEOF",
      "begin  \t data  \n  2>&1 |& end",
    ],
    [
      "cat <<-EOF 2>&1\n\tbegin  data  \n\tend\n\tEOF",
      "cat <<-EOF 2>&1\n\tbegin  data  \n\tend\n\tEOF",
      "begin  data  \nend",
    ],
    [`cat <<<${quoted} 2>&1`, `cat <<<${quoted} 2>&1`, payload],
    [
      "printf '%s' begin\\\n'  data  end' 2>&1",
      "printf '%s' begin\\\n'  data  end' 2>&1",
      "begin  data  end",
    ],
  ];
  try {
    expect(
      await finishedOutput(
        conversation,
        await run(conversation, { command: exact }, "preserve-exact"),
      ),
    ).toContain("IndentationError");
    expect(readFileSync(launched, "utf8")).toEndWith(`\n${exact}`);
    for (const [index, [command, expected, output]] of cases.entries()) {
      expect(
        await finishedOutput(
          conversation,
          await run(conversation, { command }, `preserve-${index}`),
        ),
      ).toContain(output);
      expect(readFileSync(launched, "utf8")).toEndWith(`\n${expected}`);
    }
    for (const redirect of ["&>", ">&", "&>>"]) {
      const file = join(
        root,
        `rewrite-${redirect.length}-${redirect.indexOf("&")}`,
      );
      const command = `printf '%s' ${quoted} ${redirect} ${JSON.stringify(file)}`;
      await finishedOutput(
        conversation,
        await run(conversation, { command }, `redirect-${redirect}`),
      );
      expect(readFileSync(launched, "utf8")).toEndWith(
        `\n${command.replace(
          ` ${redirect} `,
          ` ${redirect.includes(">>") ? ">>" : ">"} `,
        )}`,
      );
      expect(readFileSync(file, "utf8")).toBe(payload);
    }
  } finally {
    await harness.close(context);
    await shells.shutdown();
  }
});

// Regression: #3800 backgrounded markers still count against the live-shell cap until they exit. #3037 Record commits must retain immediate shell completions.
test("a background completion wakes the idle conversation exactly once", async () => {
  const { harness, conversation, shells } = await openShellHarness(
    new MemoryStorage(),
    { cwd: root, config: { ...config(), foregroundWaitMs: 5 } },
  );
  const drained: { id: string; marker: string }[] = [];
  for (let i = 0; i < 8; i++) {
    const marker = `drained-${i}`;
    const output = await run(
      conversation,
      { command: `printf ${marker}` },
      marker,
    );
    const background = /backgrounded as shell `([^`]+)`/.exec(output);
    if (background) drained.push({ id: background[1]!, marker });
    else expect(output).toBe(marker);
  }
  await until(
    async () => (await shellTasks(harness)).length === 0,
    "backgrounded markers to finish",
  );
  const started = await run(
    conversation,
    {
      command: "sleep 0.5; printf 'finished-%d\\n' {1..40}",
      background: true,
      limit: 6,
    },
    "bg",
  );
  const id = /shell `([^`]+)`/.exec(started)![1];
  expect(started).toContain("in the background");
  const immediate = await run(
    conversation,
    {
      command: "printf 'immediate-%-90d\\n' {1..400}; echo failed >&2; exit 7",
      background: true,
    },
    "immediate",
  );
  const immediateId = /shell `([^`]+)`/.exec(immediate)![1];
  const late = await run(
    conversation,
    { command: "sleep 1; echo late" },
    "late",
  );
  expect(late).toContain("backgrounded as shell");
  const lateId = /shell `([^`]+)`/.exec(late)![1];
  await until(
    async () => (await shellTasks(harness)).length === 0,
    "all shell tasks to finish",
  );
  await until(async () => {
    const texts = await userTexts(conversation);
    const last = (await conversation.context(context)).messages.at(-1);
    return (
      texts.some(
        (text) => text.includes(`Shell \`${id}\``) && text.includes("exited 0"),
      ) &&
      texts.some(
        (text) => text.includes(`Shell \`${lateId}\``) && text.includes("late"),
      ) &&
      texts.some(
        (text) =>
          text.includes(`Shell \`${immediateId}\``) &&
          text.includes("immediate"),
      ) &&
      last?.role === "assistant"
    );
  }, "all completions delivered and answered");
  await harness.waitForIdle(context);
  const texts = await userTexts(conversation);
  const done = texts.filter(
    (text) => text.includes(`Shell \`${id}\``) && text.includes("exited 0"),
  );
  expect(done).toHaveLength(1);
  expect(done[0]).toContain("finished");
  for (const { id: drainedId, marker } of drained) {
    const notices = texts.filter((text) =>
      text.startsWith(`Shell \`${drainedId}\``),
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(`\n${marker}`);
  }
  const completion = (shellId: string) => {
    const notices = texts.filter((text) =>
      text.includes(`Shell \`${shellId}\``),
    );
    expect(notices).toHaveLength(1);
    return notices[0]!;
  };
  const failure = completion(immediateId);
  expect(completion(lateId)).toContain("\nlate");
  const lines = done[0]!.match(/^finished-\d+$/gm)!;
  expect(lines.length).toBeLessThanOrEqual(6);
  expect(lines).toContain("finished-40");
  expect(failure).toContain("bytes truncated");
  expect(failure).toMatch(/exited 7 .*was pid \d+, pgid \d+/);
  expect(failure).toContain(
    `\nLog: ${/full log: (.*?) —/.exec(immediate)![1]}\n`,
  );
  expect(failure).toMatch(/Read offset=\d+ limit=\d+/);
  expect(failure).toContain("\nimmediate-1 ");
  expect(failure).not.toContain("\nimmediate-100 ");
  expect(failure).toContain("\nimmediate-300 ");
  expect(failure).toContain("\nfailed");
  expect(Buffer.byteLength(failure)).toBeLessThan(17 * 1024);
  const last = (await conversation.context(context)).messages.at(-1);
  expect(last?.role).toBe("assistant");
  await harness.close(context);
  await shells.shutdown();
});

// Regression: #3463 a queued command placed with a later notice still runs.
test("a queued command runs when a shell notice is placed after it", async () => {
  const go = join(root, "queued-command-go");
  expect(await Bun.spawn(["mkfifo", go]).exited).toBe(0);
  const gate = await open(go, constants.O_RDWR | constants.O_NONBLOCK);
  const { harness, conversation, shells, holding, release } =
    await openShellHarness(new MemoryStorage(), {
      cwd: root,
      config: { ...config(), foregroundWaitMs: 10_000 },
    });
  try {
    await run(
      conversation,
      { command: `read -r _ < ${JSON.stringify(go)}`, background: true },
      "bg",
    );
    await conversation.submit(
      { type: "input", content: "HOLD", requestId: "hold" },
      context,
    );
    await holding;
    const queued = await conversation.submit(
      {
        type: "input",
        content: `RUN ${JSON.stringify({ command: "printf queued" })}`,
        requestId: "queued",
      },
      context,
    );
    await gate.write("\n");
    await until(
      async () => (await shellTasks(harness)).length === 0,
      "the shell notice to queue",
    );
    release();
    expect((await queued.wait(context)).status).toBe("done");
    await harness.waitForIdle(context);
    const tail = (await conversation.context(context)).messages.slice(-5);
    expect(tail.map((message) => message.role)).toEqual([
      "user",
      "user",
      "assistant",
      "toolResult",
      "assistant",
    ]);
    expect(tail[3]!.content).toEqual([{ type: "text", text: "queued" }]);
  } finally {
    release();
    await harness.close(context);
    await shells.shutdown();
    await gate.close();
  }
});

// Regression: #2520 wait for real monitor batches before releasing the producer.
test("a monitor delivers output lines, then its completion", async () => {
  const second = join(root, "monitor-second");
  const finish = join(root, "monitor-finish");
  const { harness, conversation, shells } = await openShellHarness(
    new MemoryStorage(),
    {
      cwd: root,
      config: { ...config(), monitorFlushMs: 1, ownershipHeartbeatMs: 1 },
    },
  );
  try {
    const started = await run(
      conversation,
      {
        command: `echo first; while [ ! -f ${JSON.stringify(second)} ]; do sleep 0.01; done; echo second-λ; while [ ! -f ${JSON.stringify(finish)} ]; do sleep 0.01; done; echo final-λ`,
        monitor: true,
      },
      "mon",
    );
    const id = /shell `([^`]+)`/.exec(started)![1];
    const delivered = async (line: string) =>
      (await userTexts(conversation)).some(
        (text) =>
          text.startsWith(`[monitor ${id}]`) && text.split("\n").includes(line),
      );
    await until(() => delivered("first"), "the first monitor batch");
    writeFileSync(second, "");
    await until(() => delivered("second-λ"), "the second monitor batch");
    writeFileSync(finish, "");
    await until(
      async () => (await shellTasks(harness)).length === 0,
      "the monitor to finish",
    );
    await harness.waitForIdle(context);
    const texts = await userTexts(conversation);
    const batches = texts.filter((text) => text.startsWith(`[monitor ${id}]`));
    expect(batches.join("\n")).toContain("first");
    expect(batches.join("\n")).toContain("second");
    const lines = batches.flatMap((batch) => batch.split("\n"));
    expect(lines.filter((line) => line === "first")).toHaveLength(1);
    expect(lines.filter((line) => line === "second-λ")).toHaveLength(1);
    const completed = texts.filter((text) =>
      text.startsWith(`Shell \`${id}\``),
    );
    expect(completed).toHaveLength(1);
    expect(completed[0]).toContain("\nfinal-λ");
  } finally {
    writeFileSync(second, "");
    writeFileSync(finish, "");
    try {
      await harness.close(context);
    } finally {
      await shells.shutdown();
    }
  }
});

async function wait(conversation: Conversation, requestId: string) {
  const submission = await conversation.submit(
    { type: "input", content: "WAIT", requestId },
    context,
  );
  expect((await submission.wait(context)).status).toBe("done");
  const messages = (await conversation.context(context)).messages;
  const index = messages.findLastIndex(
    (message) => message.role === "toolResult",
  );
  return {
    text: (messages[index]!.content as Array<{ text: string }>)
      .map((block) => block.text)
      .join(""),
    next: messages[index + 1],
  };
}

test("wait ends when a shell finishes, and its notice follows the wait result once", async () => {
  const { harness, conversation, shells } = await openShellHarness(
    new MemoryStorage(),
    { cwd: root, config: config() },
  );
  const id = /shell `([^`]+)`/.exec(
    await run(
      conversation,
      { command: "sleep 0.5; echo finished", background: true },
      "bg",
    ),
  )![1];
  const waited = await wait(conversation, "wait-1");
  expect(waited.text).toBe(
    "A backgrounded shell reported; its notice follows this result.",
  );
  expect(waited.next?.role).toBe("user");
  expect(JSON.stringify(waited.next?.content)).toContain(`Shell \`${id}\``);
  await harness.waitForIdle(context);
  expect(
    (await userTexts(conversation)).filter((text) =>
      text.includes(`Shell \`${id}\``),
    ),
  ).toHaveLength(1);
  expect((await wait(conversation, "wait-2")).text).toBe(
    "No backgrounded shells to wait for.",
  );
  await harness.close(context);
  await shells.shutdown();
});

test("wait ends when a monitor prints a line, and the line follows the wait result", async () => {
  const { harness, conversation, shells } = await openShellHarness(
    new MemoryStorage(),
    { cwd: root, config: config() },
  );
  const started = await run(
    conversation,
    { command: "sleep 0.5; echo progress; sleep 30", monitor: true },
    "mon",
  );
  const id = /shell `([^`]+)`/.exec(started)![1];
  const waited = await wait(conversation, "wait");
  expect(waited.text).toBe(
    "A backgrounded shell reported; its notice follows this result.",
  );
  expect(JSON.stringify(waited.next?.content)).toContain(`[monitor ${id}]`);
  expect(JSON.stringify(waited.next?.content)).toContain("progress");
  await stopConversationShells(harness, conversation.id, context);
  await harness.close(context);
  await shells.shutdown();
});

test("user input ends a wait at once", async () => {
  const { harness, conversation, shells } = await openShellHarness(
    new MemoryStorage(),
    { cwd: root, config: config() },
  );
  await run(conversation, { command: "sleep 30", background: true }, "bg");
  const waiting = await conversation.submit(
    { type: "input", content: "WAIT", requestId: "wait" },
    context,
  );
  await waitToolActive(harness, conversation);
  await conversation.submit(
    { type: "input", content: "hello", whenBusy: "steer", requestId: "hello" },
    context,
  );
  expect((await waiting.wait(context)).status).toBe("done");
  const messages = (await conversation.context(context)).messages;
  const result = messages.find(
    (message) =>
      message.role === "toolResult" &&
      JSON.stringify(message.content).includes("ending the wait"),
  );
  expect(JSON.stringify(result?.content)).toContain(
    "User message arrived — ending the wait. 1 backgrounded shell still running; their completion will still notify.",
  );
  await stopConversationShells(harness, conversation.id, context);
  await harness.close(context);
  await shells.shutdown();
});

test("a timed-out wait escalates and moves each shell's next still-running notice one step later", async () => {
  const { harness, conversation, shells } = await openShellHarness(
    new MemoryStorage(),
    {
      cwd: root,
      config: { ...config(), scheduleSeconds: [0.5, 1, 60] },
    },
  );
  await run(conversation, { command: "sleep 30", background: true }, "a");
  const first = await wait(conversation, "wait-1");
  expect(first.text).toStartWith(
    "Waited for 0.5s. Call wait again to wait longer.\n",
  );
  expect(first.text).toContain("still running");
  const id = /shell `([^`]+)`/.exec(
    await run(conversation, { command: "sleep 30", background: true }, "b"),
  )![1];
  expect((await wait(conversation, "wait-2")).text).toStartWith(
    "Waited for 1s.",
  );
  await until(async () => {
    const task = (await shellTasks(harness)).find(
      (entry) => (entry.record.input as { shellId: string }).shellId === id,
    );
    const checkpoint = task?.record.state.checkpoint as
      | { phase?: string; step?: number }
      | undefined;
    return (
      checkpoint?.phase === "watch" &&
      checkpoint.step === 2 &&
      (await userTexts(conversation)).some((text) =>
        text.startsWith(`Shell \`${id}\` (sleep 30) still running`),
      )
    );
  }, "still-running notice and advanced checkpoint");
  const task = (await shellTasks(harness)).find(
    (entry) => (entry.record.input as { shellId: string }).shellId === id,
  )!;
  expect(task.record.state).toMatchObject({
    checkpoint: { phase: "watch", step: 2 },
  });
  const notices = (await userTexts(conversation)).filter((text) =>
    text.startsWith(`Shell \`${id}\` (sleep 30) still running`),
  );
  expect(notices).toHaveLength(1);
  const waiting = await conversation.submit(
    { type: "input", content: "WAIT", requestId: "wait-3" },
    context,
  );
  await waitToolActive(harness, conversation);
  await conversation.submit(
    {
      type: "input",
      content: "stop waiting",
      whenBusy: "steer",
      requestId: "steer",
    },
    context,
  );
  await waiting.wait(context);
  expect((await wait(conversation, "wait-4")).text).toStartWith(
    "Waited for 0.5s.",
  );
  await stopConversationShells(harness, conversation.id, context);
  await harness.close(context);
  await shells.shutdown();
});

test("still-running and inactivity notices come from deadlines in the task checkpoint", async () => {
  const db = join(root, "checkpoint.sqlite");
  const options = {
    cwd: root,
    config: { ...config(), scheduleSeconds: [0.5, 60] },
  };
  const { harness, conversation, shells } = await openShellHarness(
    await openWorkerSqliteStorage(worker, db),
    options,
  );
  const started = await run(
    conversation,
    { command: "sleep 30", background: true, inactivityReminderSeconds: 1 },
    "quiet",
  );
  const id = /shell `([^`]+)`/.exec(started)![1];
  await until(async () => {
    const texts = await userTexts(conversation);
    return (
      texts.some(
        (text) =>
          text.includes("still running") &&
          text.includes(id) &&
          !text.startsWith("[shell"),
      ) &&
      texts.some((text) =>
        text.startsWith(`[shell ${id}] still running; no new output`),
      ) &&
      ((
        (await shellTasks(harness))[0]?.record.state.checkpoint as
          | { reminders: number }
          | undefined
      )?.reminders ?? 0) >= 1
    );
  }, "a still-running and an inactivity notice counted in the checkpoint");
  await harness.close(context);
  const frozen = await openShellHarness(
    await openWorkerSqliteStorage(worker, db),
    options,
  );
  const inspection = await frozen.harness.inspect(context);
  const task = inspection.tasks.find(
    (entry) => entry.record.kind === SHELL_TASK,
  )!;
  expect(task.record.state).toMatchObject({
    checkpoint: { phase: "watch", step: 1 },
  });
  const { reminders } = task.record.state.checkpoint as { reminders: number };
  const delivered = (await userTexts(frozen.conversation)).flatMap((text) =>
    text.startsWith(`[shell ${id}] still running; no new output`)
      ? [Number(/\(reminder (\d+)\)/.exec(text)![1])]
      : [],
  );
  const queued = inspection.submissions.flatMap((submission) => {
    const match = new RegExp(`^shell:${id}:idle:(\\d+)$`).exec(
      submission.requestId ?? "",
    );
    return match && submission.status === "queued"
      ? [Number(match[1]) + 1]
      : [];
  });
  const posted = [...delivered, ...queued].sort((a, b) => a - b);
  expect(reminders).toBeGreaterThanOrEqual(1);
  expect(posted).toEqual(
    Array.from({ length: posted.length }, (_, index) => index + 1),
  );
  expect([reminders, reminders + 1]).toContain(posted.length);
  await frozen.harness.close(context);
  await frozen.shells.shutdown();
  await shells.shutdown();
});

test("a run abort keeps background shells; stop processes then stops them without a notice", async () => {
  const { harness, conversation, shells } = await openShellHarness(
    new MemoryStorage(),
    { cwd: root, config: { ...config(), foregroundWaitMs: 60_000 } },
  );
  const background = pgidOf(
    await run(conversation, { command: "sleep 30", background: true }, "bg"),
  );
  const foreground = await conversation.submit(
    {
      type: "input",
      content: `RUN ${JSON.stringify({ command: "setsid sh -c 'echo $$ > own.pid; exec sleep 30' & while [ ! -s own.pid ]; do sleep 0.01; done; echo $$ > fg.pid; exec sleep 30" })}`,
      requestId: "fg",
    },
    context,
  );
  const fgPid = await until(() => {
    try {
      return Number(readFileSync(join(root, "fg.pid"), "utf8"));
    } catch {
      return 0;
    }
  }, "the foreground command");
  await conversation.abort(context);
  expect((await foreground.wait(context)).status).toBe("unanswered");
  await until(
    () => groupMembers(fgPid).length === 0,
    "the foreground group to stop",
  );
  const own = Number(readFileSync(join(root, "own.pid"), "utf8"));
  await until(
    () => groupMembers(own).length === 0,
    "the program in its own session to stop",
  );
  expect(groupMembers(background).length).toBeGreaterThan(0);
  expect(await shellTasks(harness)).toHaveLength(1);

  const before = (await userTexts(conversation)).length;
  expect(
    await stopConversationShells(harness, conversation.id, context),
  ).toEqual({ stopped: 1, pending: [] });
  expect(groupMembers(background)).toEqual([]);
  expect(await shellTasks(harness)).toHaveLength(0);
  await until(
    async () => (await shellTasks(harness)).length === 0,
    "stopped shell tasks to settle",
  );
  await harness.waitForIdle(context);
  expect((await userTexts(conversation)).length).toBe(before);
  await harness.close(context);
  await shells.shutdown();
  rmSync(join(root, "fg.pid"), { force: true });
});

test("a reap-style abort stops background shells", async () => {
  const { harness, conversation, shells } = await openShellHarness(
    new MemoryStorage(),
    { cwd: root, config: config() },
  );
  const pgid = pgidOf(
    await run(
      conversation,
      { command: "sleep 30 & sleep 30", background: true },
      "bg",
    ),
  );
  await until(
    () => groupMembers(pgid).length === 4,
    "the wrapper, the shell and both sleeps",
  );
  await conversation.abort(context, { background: true });
  expect(groupMembers(pgid)).toEqual([]);
  expect(await shellTasks(harness)).toHaveLength(0);
  await harness.close(context);
  await shells.shutdown();
});

test("Stop processes sends TERM, then KILLs a group that ignores it", async () => {
  const { harness, conversation, shells } = await openShellHarness(
    new MemoryStorage(),
    { cwd: root, config: { ...config(), killGraceMs: 200 } },
  );
  const started = await run(
    conversation,
    {
      command:
        "trap 'echo got-term' TERM; echo armed; while :; do sleep 0.05; done",
      background: true,
    },
    "term-kill",
  );
  const pgid = pgidOf(started);
  const logPath = /full log: (\S+)/.exec(started)![1]!;
  await until(() => readFileSync(logPath, "utf8").includes("armed"), "armed");
  expect(
    await stopConversationShells(harness, conversation.id, context),
  ).toEqual({ stopped: 1, pending: [] });
  expect(readFileSync(logPath, "utf8")).toContain("got-term");
  expect(groupMembers(pgid)).toEqual([]);
  await harness.close(context);
  await shells.shutdown();
});

test("Stop processes kills a background shell's setsid descendant by its launch id", async () => {
  const { harness, conversation, shells } = await openShellHarness(
    new MemoryStorage(),
    { cwd: root, config: config() },
  );
  const escapedFile = join(root, "stop-escaped.pid");
  await run(
    conversation,
    {
      command: `setsid sh -c 'echo $$ > ${escapedFile}; exec sleep 60' & sleep 60`,
      background: true,
    },
    "setsid-stop",
  );
  const escaped = await until(() => {
    try {
      return Number(readFileSync(escapedFile, "utf8")) || undefined;
    } catch {
      return undefined;
    }
  }, "the setsid child");
  await until(() => groupMembers(escaped).length === 1, "the setsid sleep");
  expect(
    await stopConversationShells(harness, conversation.id, context),
  ).toEqual({ stopped: 1, pending: [] });
  expect(groupMembers(escaped)).toEqual([]);
  await harness.close(context);
  await shells.shutdown();
});

test("a resumed shell task of a departed daemon posts one lost notice and signals nothing", async () => {
  const db = join(root, "departed.sqlite");
  const first = await openShellHarness(
    await openWorkerSqliteStorage(worker, db),
    { cwd: root, config: config() },
  );
  const stranger = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  await first.harness.commit(async (tx) => {
    await tx.createTask(
      first.shells.task,
      {
        shellId: "departed",
        pid: stranger.pid!,
        pgid: stranger.pid!,
        logPath: join(root, "departed.log"),
        command: "sleep 30",
        startedAt: Date.now(),
        key: "agent-1",
        mode: "background",
        noticeAt: null,
        backgroundedAt: Date.now(),
        inactivityMs: 0,
      },
      {
        ownership: { kind: "conversation" },
        conversationId: first.conversation.id,
        background: true,
      },
    );
  }, context);
  await first.harness.close(context);

  const second = await openShellHarness(
    await openWorkerSqliteStorage(worker, db),
    { cwd: root, config: config() },
  );
  second.harness.resume();
  await until(
    async () => (await shellTasks(second.harness)).length === 0,
    "the task to resume and finish",
  );
  expect(groupMembers(stranger.pid!)).toEqual([stranger.pid!]);
  const lost = (await userTexts(second.conversation)).filter((text) =>
    text.includes("Shell `departed`"),
  );
  expect(lost).toHaveLength(1);
  expect(lost[0]).toContain("because the server restarted");
  stranger.kill("SIGKILL");
  await second.harness.close(context);
  await second.shells.shutdown();
});

const HOST = join(import.meta.dir, "fixtures", "durable_host.ts");

function host(args: string[]): Promise<{
  code: number | null;
  signal: string | null;
  lines: Record<string, unknown>[];
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOST, ...args], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("error", reject);
    child.on("exit", (code, signal) =>
      resolve({
        code,
        signal,
        lines: out
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
      }),
    );
  });
}

for (const killAt of ["exit-committed", "exit-submitted"]) {
  test(`a completion is posted exactly once when the host dies with SIGKILL (${killAt})`, async () => {
    const db = join(root, `${killAt}.sqlite`);
    const first = await host([
      db,
      "complete",
      killAt,
      join(root, `logs-${killAt}`),
    ]);
    expect(first.signal).toBe("SIGKILL");
    const second = await host([
      db,
      "resume",
      "none",
      join(root, `logs-${killAt}`),
    ]);
    expect(second.code).toBe(0);
    const report = second.lines.at(-1)!;
    expect(report.exitNotices).toBe(1);
    expect(report.lostNotices).toBe(0);
    expect(report.answered).toBe(true);
  }, 60_000);
}

for (const [owner, delayed] of [
  ["current-owner", ""],
  ["old-owner", ""],
  ["old-owner", "delayed-setsid"],
] as const) {
  // Regression: #4214 interrupted snapshot writes left shell state behind after recovery
  test(`groups recorded with ${owner}${delayed ? ` (${delayed})` : ""} die with a SIGKILLed host, and resume kills the setsid child and posts one lost notice`, async () => {
    const db = join(root, `survivor-${owner}-${delayed}.sqlite`);
    const logDir = join(root, `logs-survivor-${owner}-${delayed}`);
    const first = await host([db, "survive", owner, logDir, delayed]);
    expect(first.signal).toBe("SIGKILL");
    const { pgid, fgPgid, escaped } = first.lines.find(
      (line) => "pgid" in line,
    ) as Record<string, number>;
    await until(
      () => groupMembers(pgid!).length + groupMembers(fgPgid!).length === 0,
      "the daemon to stop both groups",
    );
    expect(groupMembers(escaped!)).toEqual([escaped!]);
    writeFileSync(
      join(logDir, "state", "agent-1", "fg.json.123.dead.tmp"),
      "{",
    );
    const second = await host([db, "resume", "none", logDir]);
    expect(second.code).toBe(0);
    expect(groupMembers(escaped!)).toEqual([]);
    const report = second.lines.at(-1)!;
    expect(report.lostNotices).toBe(1);
    expect(report.recoverPending).toEqual([]);
    expect(readdirSync(join(logDir, "state"))).toEqual([]);
    const third = await host([db, "resume", "none", logDir]);
    expect(third.lines.at(-1)!.lostNotices).toBe(1);
  }, 60_000);
}

// Feature: #3154 spaced shell reminders
test("shell reminders repeat only after 30k tokens or when they name a new shell", async () => {
  const { harness, conversation, shells } = await openShellHarness(
    new MemoryStorage(),
    { cwd: root, config: config() },
  );
  const dir = mkdtempSync(join(root, "spacing-"));
  const monitor = await run(
    conversation,
    {
      command: `for s in A B C; do while [ ! -e ${dir}/go-$s ]; do sleep 0.05; done; for i in 1 2 3; do echo line-$s-$i; done; done; sleep 30`,
      monitor: true,
    },
    "monitor",
  );
  const batch = async (step: string) => {
    writeFileSync(join(dir, `go-${step}`), "");
    const text = await until(
      async () =>
        (await userTexts(conversation)).find((text) =>
          text.includes(`line-${step}-3`),
        ),
      `monitor batch ${step}`,
    );
    await harness.waitForIdle(context);
    return text.includes(REMINDERS["chatty-monitor"].text);
  };
  expect(await batch("A")).toBe(true);
  expect(await batch("B")).toBe(false);
  const advised: boolean[] = [];
  const cd = async (command: string, requestId: string) =>
    advised.push(
      (
        await run(conversation, { command: `cd . && ${command}` }, requestId)
      ).includes(REMINDERS.cd.text),
    );
  for (const i of [1, 2, 3, 4]) await cd("echo small", `small-${i}`);
  for (const i of [1, 2, 3])
    await cd("printf '%025d\\n' $(seq 2000)", `big-${i}`);
  await cd("echo small", "small-5");
  expect(advised).toEqual([
    false,
    false,
    true,
    false,
    false,
    false,
    false,
    true,
  ]);
  expect(await batch("C")).toBe(true);
  await run(
    conversation,
    { command: `kill -- -${pgidOf(monitor)}` },
    "stop-monitor",
  );
  await until(
    async () => (await shellTasks(harness)).length === 0,
    "the monitor's shell task to finish",
  );
  await harness.waitForIdle(context);
  const status = "Background shells still running";
  const launch = (command: string, requestId: string) =>
    run(conversation, { command, background: true }, requestId);
  const idOf = (text: string) => /shell `([^`]+)`/.exec(text)![1]!;
  const first = idOf(await launch("sleep 30", "bg-a"));
  expect(await launch("sleep 30", "bg-b")).toContain(`- ${first} (running`);
  const quick = await launch("sleep 0.3; echo quick", "bg-c");
  expect(quick).toContain(status);
  const quickId = idOf(quick);
  const notice = await until(
    async () =>
      (await userTexts(conversation)).find((text) =>
        text.includes(`Shell \`${quickId}\``),
      ),
    "the quick shell's completion notice",
  );
  expect(notice).toContain("quick");
  expect(notice).not.toContain(status);
  await harness.waitForIdle(context);
  expect(await launch("sleep 30", "bg-d")).not.toContain(status);
  expect(await launch("sleep 30", "bg-e")).toContain(status);
  await stopConversationShells(harness, conversation.id, context);
  await harness.close(context);
  await shells.shutdown();
});

test("programs a command leaves running are kept as a background shell until they end or are stopped", async () => {
  const cwd = mkdtempSync(join(root, "left-"));
  const { harness, conversation, shells } = await openShellHarness(
    new MemoryStorage(),
    {
      cwd,
      config: { ...config(), foregroundWaitMs: 10_000, maxLiveShells: 2 },
    },
  );
  const send = (command: string, more: object = {}) =>
    run(conversation, { command, ...more }, command);
  const left = async () =>
    (await shellTasks(harness)).map(
      ({ record }) =>
        (record.state.checkpoint as { left?: string }).left ?? "running",
    );
  const idOf = (result: string) =>
    /now background shell `([^`]+)`/.exec(result)![1]!;
  const notices = async (id: string) =>
    (await userTexts(conversation)).filter((text) =>
      text.includes(`hell \`${id}\``),
    );
  expect(await Bun.spawn(["mkfifo", "own", "quiet"], { cwd }).exited).toBe(0);

  expect(await send("true & echo nothing-left")).toBe("nothing-left\n");
  expect(await left()).toEqual([]);

  const own = await send("nohup cat own & echo started; exit 3");
  expect(own).toMatch(/^Command exited 3\.\n(nohup: .*\n)?started\n/);
  expect(own).toMatch(
    /Still running: cat \(pid \d+\) — now background shell `\w+`\. You will be notified when it ends\. Stop it: `kill -- -\d+`\. Log: \S+$/m,
  );
  const quiet = await send(
    "setsid sh -c 'echo > up; exec cat quiet' >/dev/null 2>&1 & while [ ! -f up ]; do sleep 0.01; done; echo daemon",
  );
  expect(quiet).toMatch(
    /You will not be notified when it ends\. Stop it: `kill -- -\d+`\. Log: \S+$/m,
  );
  await send("sleep 60 & echo second");
  await send("sleep 60 & echo third");
  expect((await left()).toSorted()).toEqual([
    "notify",
    "notify",
    "notify",
    "quiet",
  ]);
  expect(await send("sleep 60", { background: true })).toContain(
    "limit reached (3/2)",
  );
  const waited = await conversation.submit(
    { type: "input", content: "WAIT", requestId: "wait-left" },
    context,
  );
  expect((await waited.wait(context)).status).toBe("done");
  expect(
    text(
      (await conversation.context(context)).messages.findLast(
        (message) => message.role === "toolResult",
      )?.content,
    ),
  ).toBe("No backgrounded shells to wait for.");

  writeFileSync(join(cwd, "quiet"), "");
  await until(async () => !(await left()).includes("quiet"), "the quiet end");
  writeFileSync(join(cwd, "own"), "last words\n");
  const ended = await until(
    async () => (await notices(idOf(own)))[0],
    "the notice of the end",
  );
  expect(ended).toContain("left running has ended after");
  expect(ended).toContain("last words");
  expect(await notices(idOf(quiet))).toEqual([]);

  const escaped = Number(
    /\(pid (\d+)\)/.exec(
      await send(
        "setsid sh -c 'echo > up2; exec sleep 60' >/dev/null 2>&1 & while [ ! -f up2 ]; do sleep 0.01; done; echo own-session",
      ),
    )![1],
  );
  expect(groupMembers(escaped)).toEqual([escaped]);
  expect(
    await stopConversationShells(harness, conversation.id, context),
  ).toEqual({ stopped: 3, pending: [] });
  expect(groupMembers(escaped)).toEqual([]);

  expect(
    await send(
      "setsid sh -c 'echo $$ > up3; exec sleep 60' & while [ ! -s up3 ]; do sleep 0.01; done; kill -9 0",
    ),
  ).toContain("killed by signal");
  expect(groupMembers(Number(readFileSync(join(cwd, "up3"), "utf8")))).toEqual(
    [],
  );
  expect(await left()).toEqual([]);

  const background = await send("sleep 60 & echo ready", { background: true });
  const exit = await until(
    async () =>
      (await notices(/shell `([^`]+)`/.exec(background)![1]!)).find((notice) =>
        notice.includes("Still running: sleep"),
      ),
    "the command's exit",
  );
  expect(exit).toContain("exited 0");
  expect(groupMembers(pgidOf(background)).length).toBeGreaterThan(1);
  await stopConversationShells(harness, conversation.id, context);
  expect(groupMembers(pgidOf(background))).toEqual([]);
  await harness.close(context);
  await shells.shutdown();
});
