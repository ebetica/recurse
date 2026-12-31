// Browser reads stay pinned to the share link's version, never to the mutable working tree.
import { basename, extname } from "node:path";
import {
  HttpError,
  jsonResponse,
  weakEtag,
  conditionalBytes,
  PRIVATE_REVALIDATE,
  contentDisposition,
  type BrowserRequest,
} from "recurse/requests";
import {
  DECK_BYTES,
  SLIDES_ENTRY,
  slideFallback,
  slideTheme,
} from "./protocol";
import * as artifacts from "./index";
import { readAppState, writeAppState } from "./index";
import { artifactPreview, themedHtml } from "./artifacts/index";
import {
  artifactOwner,
  artifactFailure,
  artifactHolder,
  type Address,
  type RouteStorage,
} from "./requests";
import { registerArtifactEditRoute } from "./edit_routes";
import { registerArtifactCommentRoutes } from "./comment_routes";
import { registerArtifactMessageRoutes } from "./message_routes";

// Owner-bound, attacker-influenced bytes: never shared-cached or re-sniffed.
const ARTIFACT_SAFE_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
};
const ARTIFACT_INLINE_TYPES: ReadonlySet<string> = new Set([
  "text/html",
  "text/markdown",
  "text/plain",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
  "application/pdf",
]);
/** Conservative ASCII attachment filename; never an internal storage path. */
function artifactFilename(name: string): string {
  const base = basename(name || "artifact");
  const safe = base
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 180);
  return safe || "artifact";
}

/** Saved name for a downloaded Artifact file: recurse-<title slug><ext>; non-entry pages append their own name. */
function artifactDownloadName(
  info: { id?: unknown; title?: unknown; entry?: unknown },
  path: string,
): string {
  const words = String(info.title ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  const slug =
    Array.from(words).slice(0, 80).join("").replace(/-+$/, "") ||
    String(info.id);
  if (path === info.entry) return `recurse-${slug}${extname(path)}`;
  return `recurse-${slug}-${artifactFilename(path)}`;
}

const str = (ex: BrowserRequest, name: string) => {
  const value = ex.query[name];
  return value == null ? null : String(value);
};
export function registerArtifactRoutes(route: Address, deps: RouteStorage) {
  route("GET /api/artifacts", async (ex) => {
    try {
      const owner = artifactOwner(ex.query.agent);
      const storage = await deps.storage();
      const shared = ex.guest?.artifact;
      if (shared)
        return {
          artifacts: [await artifacts.get(storage, owner, shared.id, shared)],
        };
      const selected = str(ex, "selected");
      const status = str(ex, "status");
      const listed = await artifacts.listArtifacts(storage, owner, {
        status: status ?? "ready",
        limit: ex.query.limit as number,
      });
      listed.artifacts = await artifacts.newestFirst(storage, listed.artifacts);
      if (!selected || listed.artifacts.some((item) => item.id === selected))
        return listed;
      const holder = await artifactHolder(deps, ex, owner, selected);
      if (await artifacts.hasDeletionReceipt(storage, holder, selected))
        return { ...listed, deleted_selected: selected };
      const item = await artifacts
        .get(storage, holder, selected)
        .catch((error) => {
          if (
            error instanceof artifacts.ArtifactNotFound ||
            artifacts.isBrokenArtifact(error)
          )
            return null;
          throw error;
        });
      if (!item || (status && item.status !== status)) return listed;
      if (!status && item.status === "draft")
        return { ...listed, unsaved_selected: holder };
      const deleted = holder !== owner && ex.agentExists(holder) === false;
      return {
        ...listed,
        artifacts: [
          ...listed.artifacts,
          deleted ? { ...item, owner_deleted: true as const } : item,
        ],
      };
    } catch (error) {
      if (error instanceof artifacts.ArtifactError) artifactFailure(error);
      throw error;
    }
  });

  route("GET /api/settings/deleted-agents-artifacts", async (ex) => {
    ex.ready();
    const storage = await deps.storage();
    const listed = await artifacts
      .listArtifacts(storage, null, {
        include: (agent) => ex.agentExists(agent) === false,
        limit: ex.query.limit as number,
      })
      .catch(artifactFailure);
    const sorted = await artifacts.newestFirst(storage, listed.artifacts);
    return {
      artifacts: sorted.map(({ id, owner, title }) => ({
        id,
        owner,
        title,
      })),
      more: listed.more,
      unreadable: listed.unreadable,
    };
  });

  route("GET /api/artifacts/revision", async (ex) =>
    jsonResponse(
      {
        revision: await artifacts.revision(
          await deps.storage(),
          artifactOwner(ex.query.agent),
        ),
      },
      200,
      { "cache-control": "private, no-store" },
    ),
  );

  route("GET /api/artifacts/{artifact_id}/file", async (ex) => {
    // Invariant: Active documents (html, svg) get a sandboxing CSP wherever
    // they land.
    const download = Boolean(ex.query.download);
    try {
      const [meta, raw] = await artifacts.fileBytes(
        await deps.storage(),
        await artifactHolder(deps, ex, ex.query.agent),
        ex.params.artifact_id!,
        String(ex.query.path),
        {
          version: ex.guest?.artifact?.version ?? str(ex, "version"),
          download,
        },
      );
      if (typeof meta.filename !== "string")
        throw new artifacts.ArtifactCorrupt(
          "artifact file metadata is invalid",
        );
      const filename = artifactFilename(meta.filename);
      const media = meta.media_type;
      const disposition =
        download || !ARTIFACT_INLINE_TYPES.has(media) ? "attachment" : "inline";
      const headers: Record<string, string> = {
        ...ARTIFACT_SAFE_HEADERS,
        "content-disposition": download
          ? contentDisposition(
              artifactDownloadName(
                await artifacts.get(
                  await deps.storage(),
                  String(meta.owner),
                  String(meta.id),
                  ex.guest?.artifact,
                ),
                String(meta.path),
              ),
            )
          : `${disposition}; filename="${filename}"`,
      };
      if (media.startsWith("text/html") || media === artifacts.SVG_MEDIA_TYPE)
        headers["content-security-policy"] = artifacts.ARTIFACT_ACTIVE_CSP;
      // The palette can change independently of the pinned deck bytes.
      if (!download && meta.path === SLIDES_ENTRY && raw.length <= DECK_BYTES) {
        let name: unknown;
        try {
          name = JSON.parse(raw.toString("utf8"))?.theme;
        } catch {
          // Legacy files may not be decks.
          name = null;
        }
        if (typeof name === "string") {
          const { themes } = await ex.theme();
          const selected =
            slideTheme(themes, name) ?? slideTheme(themes, slideFallback)!;
          headers["x-recurse-slide-theme"] = JSON.stringify(
            selected.slideColors,
          );
        }
      }
      const served =
        !download && media.startsWith("text/html")
          ? Buffer.from(
              themedHtml(raw.toString("utf8"), (await ex.theme()).css),
            )
          : raw;
      const body = new Uint8Array(served);
      return /^[0-9a-f]{40}$/i.test(str(ex, "version") || "")
        ? conditionalBytes(ex.request, body, media, PRIVATE_REVALIDATE, headers)
        : ex.bytes(body, media, headers);
    } catch (error) {
      if (error instanceof artifacts.ArtifactError) artifactFailure(error);
      throw error;
    }
  });

  route("GET /api/artifacts/{artifact_id}/page", async (ex) => {
    // Invariant: The running page of an HTML Artifact: always inline, always
    // sandboxed.
    try {
      const raw = await artifacts.pageBytes(
        await deps.storage(),
        await artifactHolder(deps, ex, ex.query.agent),
        ex.params.artifact_id!,
        {
          version: ex.guest?.artifact?.version ?? str(ex, "version"),
        },
      );
      const body = new TextEncoder().encode(
        artifactPreview(raw.toString("utf8"), (await ex.theme()).css),
      );
      const headers = {
        ...ARTIFACT_SAFE_HEADERS,
        "content-disposition": 'inline; filename="index.html"',
        "content-security-policy": artifacts.ARTIFACT_APP_PAGE_CSP,
      };
      return /^[0-9a-f]{40}$/i.test(str(ex, "version") || "")
        ? conditionalBytes(
            ex.request,
            body,
            "text/html",
            PRIVATE_REVALIDATE,
            headers,
          )
        : ex.bytes(body, "text/html", headers);
    } catch (error) {
      if (error instanceof artifacts.ArtifactError) artifactFailure(error);
      throw error;
    }
  });

  registerArtifactEditRoute(route, deps);
  registerArtifactCommentRoutes(route, deps);
  registerArtifactMessageRoutes(route, deps);
  const appState = async (ex: BrowserRequest) => {
    const id = ex.params.artifact_id!;
    return { owner: await artifactHolder(deps, ex, ex.query.agent), id };
  };
  route("GET /api/artifacts/{artifact_id}/app-state", async (ex) => {
    const { owner, id } = await appState(ex);
    try {
      return conditionalBytes(
        ex.request,
        await readAppState(await deps.storage(), owner, id),
        "application/json",
        ARTIFACT_SAFE_HEADERS["cache-control"]!,
        ARTIFACT_SAFE_HEADERS,
      );
    } catch (error) {
      artifactFailure(error);
    }
  });
  route("PUT /api/artifacts/{artifact_id}/app-state", async (ex) => {
    const { owner, id } = await appState(ex);
    try {
      if (
        ex.request.headers
          .get("content-type")
          ?.split(";", 1)[0]
          ?.trim()
          .toLowerCase() !== "application/json"
      )
        throw new HttpError(415, "Saved App state requires application/json");
      ex.ready();
      const bytes = new Uint8Array(await ex.request.arrayBuffer());
      await deps.mutateExternalStorage(async () =>
        writeAppState(await deps.storage(), owner, id, bytes),
      );
      return new Response(null, {
        status: 204,
        headers: { ...ARTIFACT_SAFE_HEADERS, etag: weakEtag(bytes) },
      });
    } catch (error) {
      artifactFailure(error);
    }
  });

  route("GET /api/artifacts/{artifact_id}/versions", async (ex) => {
    try {
      return await artifacts.versions(
        await deps.storage(),
        await artifactHolder(deps, ex, ex.query.agent),
        ex.params.artifact_id!,
        ex.query.limit as number,
      );
    } catch (error) {
      if (error instanceof artifacts.ArtifactError) artifactFailure(error);
      throw error;
    }
  });

  route("POST /api/artifacts/{artifact_id}/restore", async (ex) => {
    const invalid = new HttpError(400, "invalid restore request");
    const payload = await ex.json(invalid);
    const { agent, version, expected_version: expected } = payload;
    if (
      typeof agent !== "string" ||
      typeof version !== "string" ||
      (expected !== undefined &&
        expected !== null &&
        typeof expected !== "string")
    )
      throw invalid;
    try {
      const owner = await artifactHolder(deps, ex, agent);
      return await deps.mutateExternalStorage(async () =>
        artifacts.restore(
          await deps.storage(),
          owner,
          ex.params.artifact_id!,
          version,
          (expected as string | null | undefined) ?? null,
        ),
      );
    } catch (error) {
      if (error instanceof artifacts.ArtifactError) artifactFailure(error);
      throw error;
    }
  });

  route("DELETE /api/artifacts/{artifact_id}", async (ex) => {
    const payload = await ex.json(
      new HttpError(422, "invalid artifact deletion request"),
    );
    const { agent, expected_version: expected } = payload;
    if (typeof agent !== "string" || typeof expected !== "string")
      throw new HttpError(422, "agent and expected_version are required");
    const owner = await artifactHolder(deps, ex, agent);
    const { result, complete } = await deps
      .removeArtifact(owner, ex.params.artifact_id!, expected)
      .catch(artifactFailure);
    if (!complete)
      throw new HttpError(
        503,
        "Artifact was deleted, but cleanup is pending; retry",
      );
    return result;
  });
}
