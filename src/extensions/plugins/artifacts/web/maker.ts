// Who made an Artifact opened in another agent's conversation, and who gets its comments.
import { page as viewer } from "./services.js";
import { conversationId, parseConversationId } from "recurse/api";
import { artifactMount, caches } from "./artifact-state.js";
import type { ArtifactInfo } from "./model.js";

/** The agent that made the Artifact, unless it is the one being viewed. */
export function otherMaker(
  agentId: string | null,
  info: ArtifactInfo | null | undefined,
): { id: string; title: string; deleted: boolean } | null {
  if (!agentId || !info?.owner_agent_id) return null;
  const { label, cid } = parseConversationId(agentId);
  if (info.owner_agent_id === cid) return null;
  const id = conversationId(label, info.owner_agent_id);
  return {
    id,
    title: viewer.agent(id)?.title || "another agent",
    deleted: !!info.owner_deleted,
  };
}

/** The agent that holds an Artifact shown in this agent's conversation; its comments are kept under it. */
export function artifactHolder(agentId: string, artifactId: string): string {
  const info = caches.get(agentId)?.list.find((item) => item.id === artifactId);
  return otherMaker(agentId, info)?.id ?? agentId;
}

/** Who gets comments on an Artifact: its maker, or the agent being viewed once the maker is deleted. */
export function commentRecipient(
  agentId: string | null,
  artifactId: string | null,
): string | null {
  const info = agentId
    ? caches.get(agentId)?.list.find((item) => item.id === artifactId)
    : null;
  const maker = otherMaker(agentId, info);
  return maker && !maker.deleted ? maker.id : agentId;
}

/** A delivery found the maker deleted before the next list read: name the new recipient now. */
export function makerDeleted(agentId: string, artifactId: string): void {
  const info = caches.get(agentId)?.list.find((item) => item.id === artifactId);
  if (info) info.owner_deleted = true;
  const pane = artifactMount.current;
  if (pane?._rs.agentId === agentId) pane.renderShell();
}
