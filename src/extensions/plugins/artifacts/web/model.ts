// Immutable-version and URL helpers for Artifact panes.
// Untrusted error relays are displayed as text.

import {
  isFullVersion,
  type SlideColors,
  pageErrorLine,
  ARTIFACT_EDIT_MAX_BYTES,
} from "../protocol";
import { apiPath, backendFor } from "./services.js";
import { parseConversationId } from "recurse/api";

export function editBody(
  agent: string,
  base: string,
  files: Readonly<Record<string, string>>,
  key = "0".repeat(36),
  images?: string[],
) {
  const body = JSON.stringify({
    agent: parseConversationId(agent).cid,
    base,
    key,
    files,
    images: images?.length ? images : undefined,
  });
  return new TextEncoder().encode(body).length <= ARTIFACT_EDIT_MAX_BYTES
    ? body
    : null;
}

type ArtifactStatus = Parameters<typeof STATUSES.has>[0];
type ArtifactFormat = Parameters<typeof FORMATS.has>[0];

export interface ArtifactInfo {
  slideColors?: SlideColors;
  id: string;
  owner_agent_id?: string;
  owner_deleted?: true;
  title: string;
  kind: string;
  format: ArtifactFormat;
  status: ArtifactStatus;
  entry: string | null;
  filename: string;
  version: string | null;
  created_at: string;
  updated_at: string;
}

export interface ArtifactVersion {
  version: string;
  created_at: string;
  message: string;
  autosave?: boolean;
  status: ArtifactStatus;
}

const FORMATS = new Set([
  "slides",
  "markdown",
  "html",
  "text",
  "code",
  "image",
  "pdf",
  "file",
] as const);
const STATUSES = new Set(["ready", "error"] as const);

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isoTime(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return "";
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : "";
}

function normalizeArtifactInfo(value: unknown): ArtifactInfo | null {
  const obj = record(value);
  if (
    !obj ||
    typeof obj.id !== "string" ||
    !obj.id ||
    typeof obj.title !== "string" ||
    // A remote running an older version still lists these.
    obj.status === "draft"
  )
    return null;
  return {
    id: obj.id,
    ...(typeof obj.owner_agent_id === "string"
      ? { owner_agent_id: obj.owner_agent_id }
      : {}),
    ...(obj.owner_deleted === true ? { owner_deleted: true as const } : {}),
    title: obj.title,
    kind: typeof obj.kind === "string" && obj.kind ? obj.kind : "artifact",
    format: FORMATS.has(obj.format as ArtifactFormat)
      ? (obj.format as ArtifactFormat)
      : "file",
    status: STATUSES.has(obj.status as ArtifactStatus)
      ? (obj.status as ArtifactStatus)
      : "error",
    entry: typeof obj.entry === "string" && obj.entry ? obj.entry : null,
    filename:
      typeof obj.filename === "string" && obj.filename
        ? obj.filename
        : "artifact",
    version: isFullVersion(obj.version) ? obj.version.toLowerCase() : null,
    created_at: isoTime(obj.created_at),
    updated_at: isoTime(obj.updated_at),
  };
}

export function normalizeArtifactList(payload: unknown): ArtifactInfo[] {
  const wrapped = record(payload);
  const raw = Array.isArray(payload)
    ? payload
    : Array.isArray(wrapped?.artifacts)
      ? wrapped.artifacts
      : [];
  const list = raw
    .map(normalizeArtifactInfo)
    .filter((item): item is ArtifactInfo => !!item);
  return list.sort(
    (a, b) =>
      Date.parse(b.updated_at || b.created_at || "1970-01-01") -
      Date.parse(a.updated_at || a.created_at || "1970-01-01"),
  );
}

export function normalizeArtifactVersions(payload: unknown): ArtifactVersion[] {
  const wrapped = record(payload);
  const raw = Array.isArray(payload)
    ? payload
    : Array.isArray(wrapped?.versions)
      ? wrapped.versions
      : [];
  const versions: ArtifactVersion[] = [];
  for (const item of raw) {
    const obj = record(item);
    const version = isFullVersion(obj?.version)
      ? obj.version.toLowerCase()
      : null;
    if (!version) continue;
    const status = STATUSES.has(obj?.status as ArtifactStatus)
      ? (obj!.status as ArtifactStatus)
      : "ready";
    const message = typeof obj?.message === "string" ? obj.message : "";
    versions.push({
      version,
      created_at: isoTime(obj?.created_at || obj?.updated_at),
      message,
      autosave: obj?.autosave === true,
      status,
    });
  }

  return versions.filter(
    (item, index) =>
      versions.findIndex((v) => v.version === item.version) === index,
  );
}

export const isMarkdownPath = (path: string): boolean =>
  /\.(md|markdown)$/i.test(path);

export function artifactRelativePath(
  entry: string,
  path: string,
): string | null {
  let pathname: string;
  try {
    pathname = decodeURIComponent(path.split(/[?#]/)[0]!);
  } catch {
    return null;
  }
  if (!pathname || pathname.startsWith("/") || pathname.includes("\\"))
    return null;
  const parts = entry.split("/").slice(0, -1);
  for (const part of pathname.split("/")) {
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/") || null;
}

const owner = (agentId: string, version?: string | null) => ({
  agent: parseConversationId(agentId).cid,
  ...(version ? { version } : {}),
});

function address(agent: string, path: string) {
  return parseConversationId(agent).label ? backendFor(agent).url(path) : path;
}

export const artifactListUrl = (
  agentId: string,
  selected?: string | null,
  limit?: number,
): string =>
  address(
    agentId,
    apiPath("GET /api/artifacts", {
      query: {
        ...owner(agentId),
        ...(selected ? { selected } : {}),
        ...(limit ? { limit: String(limit) } : {}),
      },
    }),
  );
export const artifactFileUrl = (
  agentId: string,
  id: string,
  path: string,
  version?: string | null,
  download = false,
): string =>
  address(
    agentId,
    apiPath("GET /api/artifacts/{artifact_id}/file", {
      params: { artifact_id: id },
      query: {
        ...owner(agentId, version),
        path,
        ...(download ? { download: "1" } : {}),
      },
    }),
  );
/** The running page of an HTML Artifact, as built at publish. */
export const artifactPageUrl = (
  agentId: string,
  id: string,
  version?: string | null,
): string =>
  address(
    agentId,
    apiPath("GET /api/artifacts/{artifact_id}/page", {
      params: { artifact_id: id },
      query: owner(agentId, version),
    }),
  );
export const artifactAppStatePath = (agentId: string, id: string): string =>
  apiPath("GET /api/artifacts/{artifact_id}/app-state", {
    params: { artifact_id: id },
    query: owner(agentId),
  });
export const artifactVersionsUrl = (agentId: string, id: string): string =>
  address(
    agentId,
    apiPath("GET /api/artifacts/{artifact_id}/versions", {
      params: { artifact_id: id },
      query: owner(agentId),
    }),
  );
export const artifactRestoreUrl = (id: string): string =>
  apiPath("POST /api/artifacts/{artifact_id}/restore", {
    params: { artifact_id: id },
  });
export const artifactDeleteUrl = (id: string): string =>
  apiPath("DELETE /api/artifacts/{artifact_id}", {
    params: { artifact_id: id },
  });

export function isSafeRasterFilename(filename: string): boolean {
  return /\.(?:png|jpe?g|gif|webp|avif)$/i.test(filename);
}

interface ArtifactImagePreviewTarget {
  url: string;
  alt: string;
}

export function artifactImagePreviewTarget(
  agentId: string | null,
  selectedId: string | null,
  info: Pick<ArtifactInfo, "id" | "title" | "format" | "filename" | "version">,
  selectedVersion: string | null,
): ArtifactImagePreviewTarget | null {
  if (
    !agentId ||
    selectedId !== info.id ||
    selectedVersion !== info.version ||
    info.format !== "image" ||
    !isSafeRasterFilename(info.filename)
  )
    return null;
  return {
    url: artifactFileUrl(agentId, info.id, info.filename, selectedVersion),
    alt: info.title.trim() || info.filename || "Artifact image",
  };
}

export function externalHttpHostname(value: string | null): string | null {
  if (!value || !/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return !url.username && !url.password && url.hostname ? url.hostname : null;
  } catch {
    return null;
  }
}

export function versionGroups(versions: ArtifactVersion[]) {
  const groups: ArtifactVersion[][] = [];
  for (const item of versions) {
    const last = groups.at(-1);
    if (item.autosave && last?.[0]?.autosave) last.push(item);
    else groups.push([item]);
  }
  return groups;
}

export function versionLabel(
  item: ArtifactVersion,
  current: string | null,
): string {
  const stamp = item.created_at
    ? new Date(item.created_at).toLocaleString()
    : "Unknown time";
  const message = item.autosave ? "Autosave" : item.message.trim();
  return `${item.version.slice(0, 8)} · ${stamp}${message ? ` · ${message}` : ""}${item.version === current ? " · current" : ""}`;
}

/** An untrusted page-error relay as one short line of text. */
export function pageErrorText(data: unknown): string | null {
  if (typeof data !== "object" || data === null) return null;
  return pageErrorLine(
    (data as { recurseArtifactError?: unknown }).recurseArtifactError,
  );
}

export function artifactGeneration(
  artifacts: readonly {
    id: string;
    version: string | null;
    updated_at: string;
  }[],
): string | null {
  if (!artifacts.length) return null;
  return JSON.stringify(
    artifacts
      .map((item) => [item.id, item.version || item.updated_at] as const)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}
