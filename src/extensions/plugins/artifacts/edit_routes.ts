// Remote homes lack the repository lock required for saves.
import { jsonResponse } from "recurse/requests";
import { edit } from "./artifacts/index";
import {
  artifactFailure,
  artifactHolder,
  type Address,
  type RouteStorage,
} from "./requests";

export function registerArtifactEditRoute(route: Address, deps: RouteStorage) {
  route("PUT /api/artifacts/{artifact_id}/edit", async (ex) => {
    ex.ready();
    const { agent, base, key, files, images } = await ex.body();
    const cid = await artifactHolder(deps, ex, agent);
    const result = await deps
      .mutateExternalStorage(async () =>
        edit(await deps.storage(), cid, ex.params.artifact_id!, {
          base,
          key,
          files,
          images,
          readImage: (id, left) => ex.readImage(String(agent), id, left),
        }),
      )
      .catch(artifactFailure);
    return jsonResponse(result, "version" in result ? 200 : 409, {
      "cache-control": "private, no-store",
    });
  });
}
