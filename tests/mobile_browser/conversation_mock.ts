import type { Page, Route } from "playwright";
import { gotoRoot } from "./app_page";

export function conversationRead(base: string, id: string): RegExp {
  return new RegExp(
    `${escapeRegExp(`${base}api/conversations/${id}`)}(?:\\?[^/]*)?$`,
  );
}

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function fixtureRows(conv: any): any[] {
  if (conv.rows)
    return conv.rows.map((row: any, order: number) => ({
      offset: order * 100,
      ...row,
      order,
    }));
  const rows: any[] = [];
  if (conv.generation_marker)
    rows.push({
      id: "fixture-compaction",
      kind: "marker",
      role: "compaction",
      origin: "custom",
      text:
        conv.generation_marker.summary ?? conv.generation_marker.content ?? "",
      meta: { compact_marker: true },
      live: false,
    });
  for (const turn of conv.turns ?? [])
    for (const [segmentIndex, segment] of (turn.segments ?? []).entries()) {
      for (const [userIndex, user] of (segment.user ?? []).entries())
        rows.push({
          id: user.id ?? `${turn.turn_id}:u${segmentIndex}:${userIndex}`,
          kind: "text",
          role: "user",
          origin:
            user.origin ?? user.source ?? (user.from ? "agent" : "operator"),
          sender: user.from ?? null,
          sender_name: user.from_name ?? null,
          text: user.content ?? "",
          live: false,
        });
      for (const [toolIndex, tool] of (segment.tools ?? []).entries())
        rows.push({
          id: tool.call_id ?? `${turn.turn_id}:c${segmentIndex}:${toolIndex}`,
          kind: "tool_call",
          role: "tool",
          origin: "tool",
          text: "",
          name: tool.name,
          args: tool.input_full ?? tool.input ?? "",
          result: tool.result,
          live: false,
        });
      if (segment.assistant) {
        for (const [noticeIndex, notice] of (
          segment.assistant.notices ?? []
        ).entries())
          rows.push({
            id: `${turn.turn_id}:notice:${segmentIndex}:${noticeIndex}`,
            kind: "text",
            role: "user",
            origin: "platform",
            text: notice,
            live: false,
          });
        for (const [attachmentIndex, attachment] of (
          segment.assistant.attachments ?? []
        ).entries())
          rows.push({
            id: `${turn.turn_id}:publication:${segmentIndex}:${attachmentIndex}`,
            kind: "tool_call",
            role: "tool",
            origin: "tool",
            text: "",
            name: "publish_attachment",
            result: "published",
            attachment,
            live: false,
          });
        rows.push({
          id: segment.assistant.id ?? `${turn.turn_id}:a${segmentIndex}`,
          kind: "text",
          role: "assistant",
          origin: "assistant",
          text: segment.assistant.content ?? "",
          usage: segment.assistant.usage ?? null,
          error: segment.assistant.error ?? null,
          error_detail: segment.assistant.error_detail ?? null,
          stop_reason: segment.assistant.stop_reason ?? null,
          live: Boolean(segment.assistant.live),
        });
      }
    }
  if (conv.draft) {
    if (conv.draft.text)
      rows.push({
        id: conv.draft.message_id ?? "stream",
        kind: "text",
        role: "assistant",
        origin: "assistant",
        text: conv.draft.text,
        live: true,
      });
    for (const [toolIndex, tool] of (conv.draft.tool_calls ?? []).entries())
      rows.push({
        id:
          tool.call_id ?? `${conv.draft.message_id ?? "stream"}:c${toolIndex}`,
        kind: "tool_call",
        role: "tool",
        origin: "tool",
        text: "",
        name: tool.name ?? "tool",
        args: tool.args ?? tool.input_full ?? tool.input ?? "",
        result: tool.result ?? tool.output,
        running: Boolean(tool.active),
        input: tool.input,
        live: true,
        stat: tool.stat,
      });
  }
  return rows.map((row, order) => ({
    offset: order * 100,
    ...row,
    name: row.name ?? null,
    args: row.args ?? "",
    result: row.result ?? null,
    result_truncated: row.result_truncated ?? false,
    order,
  }));
}

export async function mockConversation(
  page: Page,
  base: string,
  id: string,
  read: () => any,
): Promise<void> {
  await page.route(conversationRead(base, id), (route) => {
    const value = read();
    return route.fulfill({
      json: Object.fromEntries(
        Object.entries(value).filter(
          ([key]) => key !== "turns" && key !== "draft",
        ),
      ),
    });
  });
  let revision = 0;
  let previous = "";
  const view = async (route: Route) => {
    const conv = read();
    const rows = fixtureRows(conv);
    const encoded = JSON.stringify(rows);
    if (encoded !== previous) {
      previous = encoded;
      revision++;
    }
    const url = new URL(route.request().url());
    const before = url.searchParams.get("before");
    const end = before
      ? Math.max(
          0,
          rows.findIndex((row) => row.id === before),
        )
      : rows.length;
    const limit = Number(url.searchParams.get("limit") ?? 100);
    const start = Math.max(0, end < 0 ? rows.length - limit : end - limit);
    const instance = `fixture:${id}:${conv.thread_generation ?? 0}`;
    return route.fulfill({
      json: {
        status: "ready",
        instance_id: instance,
        revision,
        blocks:
          url.searchParams.get("since") === String(revision)
            ? []
            : rows.slice(start, end),
        older: start > 0,
        newer: end < rows.length,
        reset:
          Boolean(url.searchParams.get("instance")) &&
          url.searchParams.get("instance") !== instance,
        removed: conv.removed ?? [],
      },
    });
  };
  await page.route(`${base}api/conversations/${id}/view?*`, view);
  await page.route(`${base}api/conversations/${id}/events?*`, (route) => {
    const conv = read();
    const rows = fixtureRows(conv);
    const encoded = JSON.stringify(rows);
    if (encoded !== previous) {
      previous = encoded;
      revision++;
    }
    const instance = `fixture:${id}:${conv.thread_generation ?? 0}`;
    const end = rows.length;
    const start = Math.max(0, end - 100);
    return route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      body:
        `retry: 100\n\n` +
        `id: ${instance}:${revision}\n` +
        "event: snapshot\n" +
        `data: ${JSON.stringify({ status: "ready", instance_id: instance, revision, blocks: rows.slice(start, end), older: start > 0, newer: false, pending: [] })}\n\n`,
    });
  });
}

export const TURN_TOTAL_USAGE = Object.freeze({
  output: 75,
  input: 300,
  cacheRead: 1_900,
  cacheWrite: 40,
  calls: 2,
  replies: 2,
  partial: false,
});

export function summary(counts: Record<string, any> = {}): any {
  return {
    tools: 0,
    shell: 0,
    read_files: 0,
    edit_files: 0,
    added: 0,
    removed: 0,
    write_files: 0,
    agents: 0,
    searches: 0,
    web: 0,
    prs: [],
    truncated: false,
    ...counts,
  };
}

export function turn(
  turnId: string,
  ask: string,
  reply: string,
  options: {
    tools?: any[];
    cursor?: number;
    summary?: any;
    rowIds?: { user: string; assistant: string };
    usage?: Record<string, number> | null;
  } = {},
): any {
  const tools = options.tools ?? [];
  const cursor = options.cursor ?? 0;
  const { rowIds } = options;
  const usage =
    options.usage === undefined
      ? { input: 120, output: 40, cacheRead: 900, cacheWrite: 60 }
      : options.usage;
  const sum =
    options.summary ?? summary({ tools: tools.length, shell: tools.length });
  const segments = [
    {
      user: [
        {
          ...(rowIds && { id: rowIds.user }),
          kind: "user",
          offset: cursor + 10,
          role: "user",
          content: ask,
          ts: 1,
        },
      ],
      tools,
      assistant: {
        ...(rowIds && { id: rowIds.assistant }),
        kind: "assistant",
        offset: cursor + 90,
        role: "assistant",
        content: reply,
        usage,
      },
      summary: sum,
    },
  ];
  const value = {
    turn_id: turnId,
    cursor,
    started_at: 1,
    ended_at: 2,
    open: false,
    status: "idle",
    summary: sum,
    partial: false,
    segments,
  };
  return value;
}

export const tree = (id = "main", status = "idle") => [
  {
    id,
    parent: null,
    updated: 1,
    title: "Coordinator",
    kind: null,
    status,
    children: 0,
    queued: 0,
    preview: "",
    muted: false,
    taken_over: false,
  },
];

export const idleConv = (rows: any[] = []) => ({
  id: "main",
  title: "Coordinator",
  parent: null,
  status: "idle",
  kind: null,
  active_run: null,
  msg_count: rows.length,
  window_cursor: 0,
  turns: [],
  rows,
});

export const runConv = (
  status = "running",
  activeRun: string | null = "run-browser",
) => ({ ...idleConv(), status, active_run: activeRun, pending: [] });

export async function openFixtureConversation(
  page: Page,
  base: string,
  conv: () => unknown,
  status = "idle",
): Promise<void> {
  await page.route(`${base}api/tree*`, (route) =>
    route.fulfill({ json: tree("main", status) }),
  );
  await mockConversation(page, base, "main", conv);
  await gotoRoot(page, base);
}

export const row = (
  id: string,
  role: string,
  text: string,
  extra: any = {},
) => ({
  id,
  kind: "text",
  role,
  origin: role === "user" ? "operator" : role,
  text,
  name: null,
  args: "",
  result: null,
  result_truncated: false,
  live: false,
  ...extra,
});
