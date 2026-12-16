// Remote homes lack the repository lock required for saves.
import { inlineRasterMediaType } from "../agents/runtime/attachments";
import type { OpenedDownload } from "../agents/runtime/attachments/preview";
import { ArtifactInvalid, ArtifactLimit } from "../artifacts";
import { edit } from "../artifacts/index";
import type { FilesRoutesDeps } from "./files";
import { apiBody } from "./request";
import { agentMarked, isOperator } from "./request_auth";
import { HttpError, jsonResponse, sendReply, type Router } from "./router";

export function registerArtifactEditRoute(
  router: Router,
  deps: FilesRoutesDeps,
  owner: (value: unknown) => string,
  failure: (error: unknown) => never,
  readWhole: (file: OpenedDownload) => Promise<Uint8Array>,
  types: Readonly<Record<string, string>>,
) {
  const { files } = deps;
  async function image(owner: string, id: string, left: number) {
    const [status, opened] = await files.composeFileDownload(owner, id);
    if (status !== 200 || !opened || opened.manifest.source !== "upload") {
      await opened?.blob.close();
      throw new ArtifactInvalid("Image upload is unavailable");
    }
    if (opened.size > left) {
      await opened.blob.close();
      throw new ArtifactLimit("Save up to 25 MiB of images at a time");
    }
    const bytes = await readWhole(opened);
    const media = inlineRasterMediaType(bytes);
    if (
      !media ||
      media !== opened.manifest.inline_media_type ||
      media !== types[id.split(".")[1]!]
    )
      throw new ArtifactInvalid("Use a PNG, JPEG, GIF or WebP image");
    return bytes;
  }
  router.api(
    "PUT /api/artifacts/{artifact_id}/edit",
    async (ex) => {
      if (agentMarked(ex) || !isOperator(ex, { allowBackendKey: true }))
        throw new HttpError(403, "only the operator can edit documents");
      deps.requireActionReady();
      const { agent, base, key, files, images } = await apiBody(ex);
      const cid = owner(agent);
      const result = await deps
        .mutateExternalStorage(() =>
          edit(deps.artifacts, cid, ex.params.artifact_id!, {
            base,
            key,
            files,
            images,
            readImage: (id, left) => image(cid, id, left),
          }),
        )
        .catch(failure);
      return sendReply(ex, result, (data) =>
        jsonResponse(data, "version" in data ? 200 : 409, {
          "cache-control": "private, no-store",
        }),
      );
    },
    { longRunning: true },
  );
}
