// The question an agent's use of an MCP server that needs sign-in puts to the user.
// The card signs in (web-card.ts); a finished sign-in answers it.
import type { Question } from "recurse/questions";

export const SIGNED_IN = "Signed in";
export const SIGN_IN_HANDLER = "mcp-sign-in";

export const signInQuestion = (server: string): Question => ({
  question: `Sign in to the MCP server ${server}?`,
  signInTo: server,
  needs: "mcp",
  answers: ["Not now", SIGNED_IN],
  handler: { name: SIGN_IN_HANDLER, data: null },
});

/** What the agent is told besides the answer. */
export const signInAnswered = async (_data: unknown, answer: string) =>
  answer === SIGNED_IN
    ? "Retry what needed it, within your original permissions."
    : "Do without this server.";
