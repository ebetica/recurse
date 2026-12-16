// Loopback chat completions for private dev servers.
export type Call = { name: string; arguments: Record<string, unknown> };
interface Plan {
  calls: Call[];
  chunks: number;
  delayMs: number;
}
type PerfPlan = Plan & { id: string; reply: number };
export type WirePlan = Plan & { reply: string; promptTokens?: number };
type Options =
  | { name: "wire" }
  | {
      name: "perf";
      stats: { requests: number; review: number; other: number };
      firstRequest: Map<string, () => void>;
      replied: Map<string, () => void>;
    }
  | {
      name: "hotpath";
      next: (
        step: number,
        tools: boolean,
        results: string[],
      ) => Promise<Call | undefined>;
    };

type Message = { role: string; content: unknown; tool_calls?: unknown[] };
const encoder = new TextEncoder();
const headers = { "content-type": "text/event-stream" };
const event = (part: object) => `data: ${JSON.stringify(part)}\n\n`;
const end = "data: [DONE]\n\n";
const usage = (prompt_tokens = 1000) => ({
  prompt_tokens,
  completion_tokens: 100,
  total_tokens: prompt_tokens + 100,
});

export function startProvider(options: Options) {
  const { name } = options;
  const perf = options.name === "perf" ? options : undefined;
  const marker =
    name === "hotpath"
      ? /HOTPATH-GATE/
      : new RegExp(`${name.toUpperCase()}-PLAN:([A-Za-z0-9_-]+)`);
  function textOf(content: unknown): string {
    if (name === "hotpath") return JSON.stringify(content);
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
      .map((part) =>
        perf && typeof part?.text !== "string" ? "" : (part?.text ?? ""),
      )
      .join("\n");
  }
  const chunk = (delta: object, finish: string | null = null) => ({
    id: name,
    object: "chat.completion.chunk",
    created: 0,
    model: "scripted",
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  function streamed(
    parts: object[],
    delayMs = 0,
    promptTokens?: number,
    done?: () => void,
  ) {
    if (name === "hotpath")
      return new Response(parts.map(event).join("") + end, { headers });
    return new Response(
      new ReadableStream({
        async start(controller) {
          try {
            for (const part of parts) {
              controller.enqueue(encoder.encode(event(part)));
              if (delayMs) await Bun.sleep(delayMs);
            }
            controller.enqueue(
              encoder.encode(
                event({
                  ...chunk({}),
                  choices: [],
                  usage: usage(promptTokens),
                }) + end,
              ),
            );
            controller.close();
          } catch (error) {
            if (!perf) throw error;
          }
          done?.();
        },
      }),
      { headers },
    );
  }
  function tool(call: Call, id: string) {
    return streamed([
      chunk({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id,
            type: "function",
            function: {
              name: call.name,
              arguments: JSON.stringify(call.arguments),
            },
          },
        ],
      }),
      chunk({}, "tool_calls"),
    ]);
  }
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: name === "hotpath" ? undefined : 0,
    async fetch(request) {
      const body = (await request.json()) as {
        messages?: Message[];
        tools?: unknown[];
        stream?: boolean;
      };
      if (perf) perf.stats.requests++;
      function answer(
        text: string,
        chunks = 1,
        delayMs = 0,
        promptTokens?: number,
        done?: () => void,
      ) {
        if (perf && body.stream === false) {
          done?.();
          return Response.json({
            id: name,
            object: "chat.completion",
            created: 0,
            model: "scripted",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: text },
                finish_reason: "stop",
              },
            ],
            usage: usage(),
          });
        }
        if (name === "hotpath")
          return streamed([
            chunk({ role: "assistant", content: text }),
            chunk({}, "stop"),
          ]);
        const size = Math.ceil(text.length / Math.max(1, chunks));
        const parts: object[] = [chunk({ role: "assistant", content: "" })];
        for (let at = 0; at < text.length; at += size)
          parts.push(chunk({ content: text.slice(at, at + size) }));
        parts.push(chunk({}, "stop"));
        return streamed(parts, delayMs, promptTokens, done);
      }
      const messages = body.messages ?? [];
      const safety = messages.some(
        (m) =>
          (m.role === "system" || m.role === "developer") &&
          textOf(m.content).includes("You are pi-safety"),
      );
      if (safety) {
        if (perf) perf.stats.review++;
        return answer("OK");
      }
      const last = messages.findLastIndex(
        (m) => m.role === "user" && marker.test(textOf(m.content)),
      );
      const after = messages.slice(last + 1);
      const assistants = after.filter((m) => m.role === "assistant");
      const step = assistants.filter((m) => m.tool_calls?.length).length;
      const tools = !!body.tools?.length;
      if (options.name === "hotpath") {
        if (last < 0) return answer("Done.");
        const results = after
          .filter((m) => m.role === "tool")
          .map((m) => JSON.stringify(m.content));
        const call = await options.next(step, tools, results);
        return call ? tool(call, `call_${step}`) : answer("Done.");
      }
      if (
        last < 0 ||
        !tools ||
        (perf &&
          assistants.some((m) => !m.tool_calls?.length && textOf(m.content)))
      ) {
        if (perf) perf.stats.other++;
        return answer(perf ? "Perf conversation" : "Wire conversation");
      }
      const encoded = marker.exec(textOf(messages[last]!.content))![1]!;
      const plan: PerfPlan | WirePlan = JSON.parse(
        Buffer.from(encoded, "base64url").toString(),
      );
      if ("id" in plan) {
        if (!step) perf?.firstRequest.get(plan.id)?.();
        const call = plan.calls[step];
        if (call) return tool(call, `call_${plan.id}_${step}`);
        return answer(
          markdown(plan.reply, plan.id, true),
          plan.chunks,
          plan.delayMs,
          undefined,
          () => perf?.replied.get(plan.id)?.(),
        );
      }
      if (assistants.length !== step) return answer("Done.");
      const call = plan.calls[step];
      if (call)
        return tool(
          call,
          `call_${step}_${Math.random().toString(36).slice(2)}`,
        );
      return answer(plan.reply, plan.chunks, plan.delayMs, plan.promptTokens);
    },
  });
}

function encode(plan: PerfPlan | WirePlan, ask: string) {
  return `${ask}\n${"id" in plan ? "PERF" : "WIRE"}-PLAN:${Buffer.from(JSON.stringify(plan)).toString("base64url")}`;
}
export function planMessage(plan: PerfPlan) {
  const { id } = plan;
  return {
    id,
    content: encode(
      plan,
      `Perf load turn ${id}: please run the planned tools and summarize.`,
    ),
  };
}
export const planText = (plan: Partial<WirePlan>, ask = "Run the plan.") =>
  encode({ calls: [], reply: "Done.", chunks: 1, delayMs: 0, ...plan }, ask);

/** Deterministic Markdown of about `bytes` characters. */
function markdown(bytes: number, salt: string, perf: boolean): string {
  const parts: string[] = [];
  let size = 0;
  for (let i = 0; size < bytes; i++) {
    const block =
      i % 4 === 0
        ? `## Section ${i} (${salt})\n\nThe change keeps **each module** to one job; see \`src/module_${i}.ts\` for ${perf ? `the [details](#section-${i})` : "details"}.\n`
        : i % 4 === 1
          ? `- item one for ${salt}\n- item two with \`code\`\n- item three, a longer note about latency and caching\n`
          : i % 4 === 2
            ? '```ts\nexport function handler(input: string): number {\n  return input.split(",").length;\n}\n```\n'
            : `| route | p50 | p95 |\n| --- | --- | --- |\n| /api/tree | ${i} | ${i * 3} |\n${perf ? `| /view | ${i + 1} | ${i * 4} |\n` : ""}`;
    parts.push(block);
    size += block.length + 1;
  }
  return parts.join("\n");
}
export function harness(name: "perf" | "wire") {
  const perf = name === "perf";
  const now = perf ? () => performance.now() : Date.now;
  function log(text: string): void {
    console.log(`[${name} ${new Date().toISOString().slice(11, 19)}] ${text}`);
  }

  async function run(cmd: string[], cwd: string, env?: Record<string, string>) {
    const child = Bun.spawn(cmd, {
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
      detached: perf,
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0)
      throw new Error(
        `${(perf ? cmd.slice(0, 3) : cmd).join(" ")} exited ${code}: ${err}`,
      );
    return out;
  }
  async function until<T>(
    check: () => Promise<T | null | undefined | false>,
    ms: number,
    what: string,
    intervalMs = perf ? 250 : 100,
  ): Promise<T> {
    const deadline = now() + ms;
    for (;;) {
      const value = await check().catch(() => null);
      if (value) return value;
      if (now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await Bun.sleep(intervalMs);
    }
  }
  return {
    log,
    run,
    until,
    markdown: (bytes: number, salt: string) => markdown(bytes, salt, perf),
  };
}
