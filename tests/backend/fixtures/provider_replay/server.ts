// Recorded provider bytes cross a real loopback HTTP/WebSocket boundary.
// Request validation ignores conversation text, never model/tool/effort fields.
// Fixtures keep public output; echoed prompts, identifiers and signatures are padded.
// JSON provenance records capture date/model/Pi; original chunk sizes/timing remain.
import { isDeepStrictEqual } from "node:util";

export interface Recording {
  provenance: { date: string; model: string; pi: string; scenario: string };
  model: import("@earendil-works/pi-ai").Model<
    import("@earendil-works/pi-ai").Api
  >;
  exchanges: {
    transport: "sse" | "websocket";
    path: string;
    request: Record<string, unknown>;
    requestHeaders: Record<string, string>;
    status: number;
    headers: Record<string, string>;
    /** `drop` ends the connection there, mid-reply (hand-written fixtures). */
    chunks: { ms: number; data: string; drop?: true }[];
  }[];
}

/** Allowlist protocol headers; credentials/account/session headers never persist. */
export function protocolHeaders(
  headers: Pick<Headers, "has" | "get">,
): Record<string, string> {
  return Object.fromEntries(
    [
      "content-type",
      "anthropic-version",
      "anthropic-beta",
      "openai-beta",
      "x-codex-beta-features",
    ].flatMap((name) =>
      headers.has(name) ? [[name, headers.get(name)!]] : [],
    ),
  );
}

/** Keep provider controls and tool schemas, but no private conversation text. */
export function requestShape(request: Record<string, unknown>) {
  const shape: Record<string, unknown> = {};
  // Invariant: Responses tools declared in additional_tools input items
  // (Pi 1.4) compare like top-level tools (earlier recordings).
  const declared = Array.isArray(request.input)
    ? request.input.flatMap((item) =>
        item?.type === "additional_tools" ? item.tools : [],
      )
    : [];
  const body =
    "tools" in request || !declared.length
      ? request
      : { ...request, tools: declared };
  for (const key of [
    "model",
    "stream",
    "store",
    "reasoning",
    "thinking",
    "max_tokens",
    "max_output_tokens",
    "output_config",
    "text",
    "include",
    "tool_choice",
    "parallel_tool_calls",
    "tools",
  ])
    if (key in body)
      shape[key] =
        key === "tools"
          ? JSON.parse(
              JSON.stringify(body[key], (key, value) =>
                ["description", "cache_control"].includes(key)
                  ? undefined
                  : value,
              ),
            )
          : body[key];
  for (const key of ["input", "messages", "instructions", "system"])
    if (key in body)
      shape[key] = Array.isArray(body[key])
        ? body[key].length
          ? "nonempty array"
          : "empty array"
        : typeof body[key];
  return shape;
}

/** Additional Recurse tools are allowed; recorded tools must remain intact. */
function checkRequest(
  expected: Record<string, unknown>,
  body: Record<string, unknown>,
) {
  const actual = requestShape(body);
  for (const [key, value] of Object.entries(expected)) {
    // Invariant: Pi 1.6.1 sends the Codex system prompt as an input item, not
    // top-level instructions (earlier recordings); both are prompt text.
    if (key === "instructions") continue;
    if (
      key === "tools" &&
      Array.isArray(value) &&
      Array.isArray(actual.tools)
    ) {
      for (const tool of value) {
        const match = actual.tools.find(
          (candidate: any) => candidate.name === tool.name,
        );
        if (!isDeepStrictEqual(tool, match))
          throw new Error(`request mismatch: tool ${tool.name}`);
      }
    } else if (!isDeepStrictEqual(value, actual[key])) {
      throw new Error(`request mismatch: ${key}`);
    }
  }
}

async function requestText(request: Request): Promise<string> {
  const bytes = new Uint8Array(await request.arrayBuffer());
  const decoded =
    request.headers.get("content-encoding") === "zstd"
      ? (
          Bun as unknown as {
            zstdDecompressSync(bytes: Uint8Array): Uint8Array;
          }
        ).zstdDecompressSync(bytes)
      : bytes;
  return new TextDecoder().decode(decoded);
}

/** Codex compresses HTTP requests, but sends plain JSON WebSocket frames. */
export async function requestBody(
  request: Request,
): Promise<Record<string, unknown>> {
  return JSON.parse(await requestText(request));
}

/** Parser tests may scale delays to zero; live-state tests keep recorded pacing (default 1). */
export function replayProvider(
  recording: Recording,
  {
    timeScale = 1,
    sseRequestText,
    beforeUpgrade,
    verifyHeaders,
  }: {
    timeScale?: number;
    beforeUpgrade?: () => Promise<void> | undefined;
    sseRequestText?: WeakMap<Record<string, unknown>, string>;
    verifyHeaders?: (headers: Pick<Headers, "has" | "get">) => void;
  } = {},
) {
  if (!Number.isFinite(timeScale) || timeScale < 0)
    throw new Error("invalid replay time scale");
  const failures: string[] = [];
  const requests: Record<string, unknown>[] = [];
  const requestHeaders: Record<string, string>[] = [];
  const cursors = { sse: 0, websocket: 0 };
  let websocketConnections = 0;
  let resolveWebsocketClosed!: () => void;
  const websocketClosed = new Promise<void>((resolve) => {
    resolveWebsocketClosed = resolve;
  });
  const select = (
    transport: "sse" | "websocket",
    path: string,
    body: Record<string, unknown>,
    headers: Pick<Headers, "has" | "get">,
  ) => {
    const exchange = recording.exchanges.filter(
      (entry) => entry.transport === transport,
    )[cursors[transport]++];
    if (!exchange) throw new Error(`unexpected ${transport} request`);
    if (path !== exchange.path)
      throw new Error(`request mismatch: path ${path}`);
    checkRequest(exchange.request, body);
    verifyHeaders?.(headers);
    const actualHeaders = protocolHeaders(headers);
    for (const [name, value] of Object.entries(exchange.requestHeaders))
      if (actualHeaders[name] !== value)
        throw new Error(`request mismatch: header ${name}`);
    requests.push(body);
    requestHeaders.push(actualHeaders);
    return exchange;
  };
  const send = async (
    chunks: Recording["exchanges"][number]["chunks"],
    emit: (bytes: Uint8Array) => void,
  ) => {
    let previous = 0;
    for (const chunk of chunks) {
      await Bun.sleep(Math.max(0, chunk.ms - previous) * timeScale);
      previous = chunk.ms;
      if (chunk.drop) throw new Error("connection dropped");
      emit(new Uint8Array(Buffer.from(chunk.data, "base64")));
    }
  };
  const server = Bun.serve<{
    path: string;
    headers: Pick<Headers, "has" | "get">;
    tools?: unknown;
  }>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      const url = new URL(request.url);
      const path = url.pathname + url.search;
      if (request.headers.get("upgrade") === "websocket") {
        await beforeUpgrade?.();
        if (
          server.upgrade(request, { data: { path, headers: request.headers } })
        )
          return;
        return new Response("upgrade failed", { status: 400 });
      }
      try {
        if (request.method !== "POST")
          throw new Error("request mismatch: method");
        const text = await requestText(request);
        const body: Record<string, unknown> = JSON.parse(text);
        const exchange = select("sse", path, body, request.headers);
        sseRequestText?.set(body, text);
        return new Response(
          new ReadableStream({
            async start(controller) {
              try {
                await send(exchange.chunks, (bytes) =>
                  controller.enqueue(bytes),
                );
                controller.close();
              } catch (error) {
                controller.error(error);
              }
            },
          }),
          { status: exchange.status, headers: exchange.headers },
        );
      } catch (error) {
        failures.push(String(error));
        return new Response(String(error), { status: 400 });
      }
    },
    websocket: {
      close() {
        resolveWebsocketClosed();
      },
      open() {
        websocketConnections++;
      },
      async message(socket, message) {
        try {
          const body = JSON.parse(String(message));
          if (body.type !== "response.create")
            throw new Error("request mismatch: WebSocket type");
          // Invariant: A continuation (previous_response_id) keeps the tools
          // its chain declared; Pi 1.4 does not declare them again.
          const tools =
            requestShape(body).tools ??
            (body.previous_response_id === undefined
              ? undefined
              : socket.data.tools);
          socket.data.tools = tools;
          const exchange = select(
            "websocket",
            socket.data.path,
            tools === undefined ? body : { ...body, tools },
            socket.data.headers,
          );
          await send(exchange.chunks, (bytes) =>
            socket.sendText(new TextDecoder().decode(bytes)),
          );
        } catch (error) {
          failures.push(String(error));
          socket.close(1008, "recording mismatch");
        }
      },
    },
  });
  return {
    server,
    baseUrl: server.url.origin,
    requests,
    requestHeaders,
    failures,
    websocketClosed,
    get websocketConnections() {
      return websocketConnections;
    },
    assertComplete() {
      if (failures.length) throw new Error(failures.join("\n"));
      if (requests.length !== recording.exchanges.length)
        throw new Error("unused recorded exchanges");
    },
  };
}
