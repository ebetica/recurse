// An Artifact file tab is pinned to a publication and may only follow siblings inside it.
import { artifactWorkingPath } from "../protocol";
import { documentTabs } from "recurse/document-view";
import { parseConversationId } from "recurse/api";
import { artifactFileUrl, artifactRelativePath } from "./model.js";

interface Target {
  agent: string;
  artifact: string;
  version: string;
  path: string;
  owner?: string;
}

let open: ReturnType<typeof documentTabs>;

export function openArtifactFile(target: Target, fragment = ""): boolean {
  return open(
    JSON.stringify([
      target.agent,
      target.artifact,
      target.version,
      target.path,
      target.owner || parseConversationId(target.agent).cid,
    ]),
    fragment,
  );
}

export function registerFiles(signal: AbortSignal) {
  open = documentTabs("artifact", signal, (key) => {
    const parts = key(5, 2048);
    if (!parts) return null;
    const [agent, artifact, version, path, owner] = parts;
    if (!/^[0-9a-f]{40}$/.test(version!) || path!.startsWith("/")) return null;
    const target = {
      agent: agent!,
      artifact: artifact!,
      version: version!,
      path: path!,
      owner: owner!,
    };

    const url = (path: string) =>
      artifactFileUrl(target.agent, target.artifact, path, target.version);
    return {
      agent: target.agent,
      path: target.path,
      invalidPath: "File not found. Choose a file inside this Artifact.",
      url: url(target.path),
      comment: {
        id: `${target.artifact}/${target.version}/${target.path}`,
        version: target.version,
        path: `${artifactWorkingPath(target.owner, target.artifact)}/${target.path}`,
      },
      resolveRelative(path) {
        const sibling = artifactRelativePath(target.path, path);
        return sibling ? url(sibling) : null;
      },
      openRelative(path, hash) {
        const sibling = artifactRelativePath(target.path, path);
        return (
          !!sibling && openArtifactFile({ ...target, path: sibling }, hash)
        );
      },
    };
  });
}
