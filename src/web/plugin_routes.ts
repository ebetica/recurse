// Only the instance reserves paths. A running plugin can answer its own addresses, never add or replace another's.
import { abortable } from "../utils";
import { pluginAddresses } from "../extensions/plugins";
import {
  CidMutex,
  type AppErrorReport,
  type ConversationStore,
} from "../agents/storage";
import { guestName } from "../auth";
import type { Delivered } from "../shared/api/index";
import { readTheme } from "../themes";
import type { OwnPlugins } from "../extensions/plugins/own";
import type { createMessageSender } from "./deliver_message";
import { apiBody, expectReader, guestOf, personOf } from "./request";
import { agentMarked, isOwner } from "./request_auth";
import { offlineSources } from "../shared/preview";
import { HttpError, type Router, type Exchange } from "./router";
import type { registerFileRoutes, FilesRoutesDeps } from "./files";

const ACTIVE_CSP = `default-src 'none'; sandbox allow-scripts; ${offlineSources}`;
export function registerPluginRoutes(
  router: Router,
  plugins: Pick<OwnPlugins, "address">,
  services: {
    files: FilesRoutesDeps;
    uploads: ReturnType<typeof registerFileRoutes>;
    delivery?: {
      sendMessage: ReturnType<typeof createMessageSender>;
      store: ConversationStore;
    };
    mayRead?(ex: Exchange, agent: string): boolean;
  },
) {
  const { files, uploads, delivery } = services;
  const lock = new CidMutex();
  // A retry can reach a different build of the same plugin.
  const replies = new Map<string, Promise<Delivered>>();
  for (const [key, policy] of pluginAddresses) {
    router.reply(
      key,
      async (ex) => {
        const owner =
          !agentMarked(ex) &&
          isOwner(ex, { allowBackendKey: !policy.path.startsWith("/api/v1/") });
        if (policy.owner && !owner) throw new HttpError(403, policy.owner);
        if (policy.reader) expectReader(ex, ex.query.reader);
        const person = personOf(ex);
        const session = guestOf(ex);
        const guest = session
          ? {
              id: session.guest_id,
              name: person ?? guestName(session.guest_id),
              canMessage:
                session.link.can_message && !session.link.scope.artifact,
              artifact: session.link.scope.artifact
                ? { ...session.link.scope.artifact }
                : undefined,
            }
          : undefined;
        if (policy.comment && !(guest ? guest.canMessage : owner))
          throw new HttpError(403, "you can't write comments here");
        const headers = new Headers();
        for (const header of [
          "content-type",
          "if-none-match",
          "origin",
          "host",
        ]) {
          const value = ex.request.headers.get(header);
          if (value !== null) headers.set(header, value);
        }
        function messages() {
          if (
            !delivery ||
            !owner ||
            !(key.endsWith("/message") || key.endsWith("/errors"))
          )
            throw new HttpError(403);
          return delivery;
        }
        const pin = guest?.artifact;
        const id = ex.params.artifact_id;
        if (pin && id && pin.id !== id) throw new HttpError(403);
        const result = await plugins.address(key, (signal) => ({
          params: { ...ex.params },
          query: pin ? { ...ex.query, version: pin.version } : { ...ex.query },
          owner,
          person,
          guest,
          request: {
            headers,
            url: ex.request.url,
            arrayBuffer: () => abortable(ex.request.arrayBuffer(), signal),
          },
          body: () => abortable(apiBody(ex), signal),
          json: (failure) =>
            abortable(uploads.requestJson(ex, failure), signal),
          ready: files.requireActionReady,
          mayRead: (agent) => services.mayRead?.(ex, agent) ?? false,
          agentExists: files.agentExists,
          theme: () => readTheme(files.themesFile),
          bytes: uploads.bytesResponse,
          readImage: (ownerId, id, left) => {
            if (!owner || !key.endsWith("/edit")) throw new HttpError(403);
            return uploads.readImage(ownerId, id, left);
          },
          sendOnce: async (id, send) => {
            messages();
            const cached = replies.get(id);
            if (cached) return cached;
            const reply = send();
            replies.set(id, reply);
            try {
              const sent = await reply;
              setTimeout(() => replies.delete(id), 60 * 60_000).unref();
              return sent;
            } catch (error) {
              replies.delete(id);
              throw error;
            }
          },
          send: (agent, content, id, app) =>
            messages().sendMessage(
              agent,
              { content, client_message_id: id },
              ex,
              null,
              app,
            ),
          withLock: (agent, work) => lock.withLock(agent, work),
          reports: (agent) => {
            const row = messages().store.metadataSnapshot(agent, [
              "app_error_reports",
              "operator_message_at",
            ]);
            return {
              reports: (row?.app_error_reports ?? []) as AppErrorReport[],
              after: (row?.operator_message_at ?? null) as number | null,
            };
          },
          record: (agent, reports) =>
            messages().store.recordAppErrorReports(agent, reports),
        }));
        if (
          result instanceof Response &&
          /^(text\/html|image\/svg\+xml)$/i.test(
            result.headers.get("content-type")?.split(";")[0]?.trim() ?? "",
          ) &&
          !result.headers.has("content-security-policy")
        ) {
          const headers = new Headers(result.headers);
          headers.set("content-security-policy", ACTIVE_CSP);
          return new Response(result.body, {
            status: result.status,
            statusText: result.statusText,
            headers,
          });
        }
        return result;
      },
      policy,
      !policy.unlisted,
    );
  }
}
