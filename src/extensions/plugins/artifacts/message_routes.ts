// What an App sends to the agent that owns it: messages the user acted to send,
// and uncaught errors, sent without a click. Both routes check who asks and the
// version. Errors have a limit per user message.
import { createHash } from "node:crypto";
import { get } from "./artifacts";
import { errorPlaces } from "./index";
import {
  artifactFailure,
  artifactHolder,
  type Address,
  type RouteStorage,
} from "./requests";
import { HttpError, type BrowserRequest as Exchange } from "recurse/requests";
import {
  MAX_ERROR_REPORTS,
  MAX_PAGE_ERRORS,
  pageErrorFrames,
  pageErrorLine,
  pageErrorReport,
  type PageError,
} from "./contract";

/** Reports remembered per agent; an App's current version needs only the latest. */
const REPORTS_KEPT = 30;
const digest = (...parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);

export function registerArtifactMessageRoutes(
  route: Address,
  deps: RouteStorage,
) {
  const requireAgent = (ex: Exchange, agent: string) => {
    if (ex.agentExists(agent) === false)
      throw new HttpError(
        409,
        "The agent that made this App was deleted, so it can’t take messages.",
      );
  };
  const loadApp = async (ex: Exchange, agent: string) => {
    const app = await get(
      await deps.storage(),
      agent,
      ex.params.artifact_id!,
    ).catch(artifactFailure);
    if (app.format !== "html")
      throw new HttpError(400, "only an App can send messages");
    return app;
  };
  type App = Awaited<ReturnType<typeof loadApp>>;
  const requireCurrent = (app: App, version: unknown) => {
    if (app.current_version === null || app.current_version !== version)
      throw new HttpError(
        409,
        "This is an old version of the App. Open the current version to send messages.",
      );
    return app.current_version;
  };
  const deliver = (
    ex: Exchange,
    agent: string,
    app: App,
    content: string,
    id: string,
  ) =>
    ex
      .send(agent, content, id, {
        id: app.id,
        title: app.title,
      })
      .catch((error: unknown) => {
        if (error instanceof HttpError && error.status === 404)
          throw new HttpError(
            409,
            "The agent can’t take messages right now. Try again later.",
          );
        throw error;
      });
  route("POST /api/artifacts/{artifact_id}/message", async (ex) => {
    const body = await ex.body();
    const { content, version, client_message_id: id } = body;
    if (typeof content !== "string" || !content.trim())
      throw new HttpError(422, "the message is empty");
    if (typeof id !== "string")
      throw new HttpError(422, "invalid client_message_id");
    const agent = await artifactHolder(deps, ex, ex.query.agent);
    const app = await loadApp(ex, agent);
    const key = JSON.stringify([agent, app.id, version, id]);
    return ex.sendOnce(key, () => {
      requireCurrent(app, version);
      requireAgent(ex, agent);
      return deliver(ex, agent, app, content, id);
    });
  });

  // No click is behind these, so only the user's next message allows more.
  const report = async (
    ex: Exchange,
    agent: string,
    body: Record<string, unknown>,
  ) => {
    const app = await loadApp(ex, agent);
    const version = requireCurrent(app, body.version);
    requireAgent(ex, agent);
    const { reports, after } = ex.reports(agent);
    const known = new Set(reports.flatMap((sent) => sent.errors));
    const fresh = new Map<string, PageError>();
    for (const error of body.errors as (Partial<PageError> | null)[]) {
      const text = pageErrorLine(error?.text);
      if (text === null) throw new HttpError(422, "invalid errors");
      const key = digest(app.id, version, text);
      if (!known.has(key))
        fresh.set(key, { text, at: pageErrorFrames(error!.at) });
    }
    if (!fresh.size) return { sent: true };
    if (
      reports.filter((sent) => sent.after === after).length >= MAX_ERROR_REPORTS
    )
      return { sent: false };
    const errors = [...fresh.values()];
    const places = await errorPlaces(
      await deps.storage(),
      agent,
      app.id,
      version,
      errors.map(({ at }) => at),
    );
    const keys = [...fresh.keys()];
    await deliver(
      ex,
      agent,
      app,
      pageErrorReport(
        { ...app, owner_agent_id: agent },
        version,
        errors.map(({ text }, index) =>
          places[index] ? `${text} (${places[index]})` : text,
        ),
      ),
      digest(...keys),
    );
    ex.record(
      agent,
      [...reports, { after, errors: keys }].slice(-REPORTS_KEPT),
    );
    return { sent: true };
  };
  route("POST /api/artifacts/{artifact_id}/errors", async (ex) => {
    const body = await ex.body();
    if (!Array.isArray(body.errors) || body.errors.length > MAX_PAGE_ERRORS)
      throw new HttpError(422, "invalid errors");
    // Invariant: one report at a time per agent, so tabs that report together
    // send an error once, stay within the limit and see its real outcome.
    const agent = await artifactHolder(deps, ex, ex.query.agent);
    return ex.withLock(agent, () => report(ex, agent, body));
  });
}
