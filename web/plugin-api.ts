// recurse/api: built-in and installed plugins share the page's implementation.
export { apiPath } from "../src/shared/api/index.js";
export {
  parseConversationId,
  conversationId,
} from "./backends/conversation-id/index.js";
export {
  agentLinkUrl,
  readAgentLink,
  readArtifactLink as readDocumentLink,
} from "./deep-link.js";
export type { ApiReply } from "../src/shared/api/index.js";
