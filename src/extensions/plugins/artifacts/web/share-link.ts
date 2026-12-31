// The Artifact pane's Copy link. The owner gets a new read-only share link
// (src/web/share_links.ts) to this Artifact that opens the
// Artifact-only view; a guest, who can't create links, gets the plain address.
import { page as viewer } from "./services.js";
import { artifactOnlyLinkUrl } from "./urls.js";
import { copyLink, flashNotice } from "recurse/ui";

/** The share link's label: the Artifact's title, cut to the 64-character limit. */
function labelOf(title: string): string {
  const label = [...title.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim()]
    .slice(0, 64)
    .join("")
    .trim();
  return label || "Artifact";
}

export async function copyArtifactShareLink(
  notice: HTMLElement,
  target: {
    agent: string;
    /** A share link ends with its agent, so a deleted agent's Artifact has none. */
    shareable: boolean;
    artifact: string;
    version: string;
    title: string;
    page: string | null;
    section: string | null;
  },
): Promise<void> {
  const { agent, artifact, page, section } = target;
  const operator = viewer.access().canOperate;
  if (!operator || !target.shareable) {
    await copyLink(
      artifactOnlyLinkUrl(location.href, agent, artifact, page, section),
      notice,
      operator ? "Link copied. Only you can open it." : undefined,
    );
    return;
  }
  // Invariant: no await before the clipboard write starts, so Safari keeps
  // the tap's user activation; the URL arrives later as a pending Blob.
  const minted = mint(
    agent,
    target.title,
    artifact,
    target.version,
    page,
    section,
  );
  const blob = minted.then(
    ({ url }) => new Blob([url], { type: "text/plain" }),
  );
  blob.catch(() => {});
  const copied =
    typeof ClipboardItem !== "undefined" && navigator.clipboard?.write
      ? navigator.clipboard
          .write([new ClipboardItem({ "text/plain": blob })])
          .then(
            () => true,
            () => false,
          )
      : minted.then(
          ({ url }) => viewer.copyText(url),
          () => false,
        );
  const link = await minted.catch((error: Error) => error);
  if (link instanceof Error) {
    flashNotice(notice, link.message);
    return;
  }
  if (!(await copied)) {
    await viewer
      .remote("")
      .call("DELETE /api/settings/share-links/{id}", {
        params: { id: link.id },
      })
      .catch(() => null);
    flashNotice(notice, "Could not copy link");
    return;
  }
  flashNotice(notice, "Share link copied (view only, 7 days)");
}

async function mint(
  agent: string,
  title: string,
  artifact: string,
  version: string,
  page: string | null,
  section: string | null,
): Promise<{ id: string; url: string }> {
  const response = await viewer
    .remote("")
    .call("POST /api/settings/share-links", {
      body: {
        label: labelOf(title),
        agent,
        artifact,
        version,
        can_message: false,
        expires_days: 7,
      },
    })
    .catch(() => null);
  if (!response?.ok) {
    const data = (await response?.json().catch(() => ({}))) as
      | { detail?: unknown }
      | undefined;
    throw new Error(
      typeof data?.detail === "string"
        ? `Could not create link: ${data.detail}`
        : "Could not create link",
    );
  }
  const reply = await response.json();
  if (reply.artifact !== artifact || reply.version !== version) {
    await viewer.remote("").call("DELETE /api/settings/share-links/{id}", {
      params: { id: reply.id },
    });
    throw new Error("This server cannot share just one Artifact version");
  }
  const [path, secret] = reply.path.split("#", 2).map(String);
  const query = new URLSearchParams({ artifact });
  if (page) query.set("page", page);
  if (section !== null) query.set("section", section);
  const url = new URL(`${path}?${query}`, location.href);
  url.hash = secret!;
  return { id: reply.id, url: url.href };
}
