/** Sent with a tab's version check: its random id, then the agent whose chat it shows, if any. */
export const VIEWING_HEADER = "x-recurse-viewing";

export interface PersonHere {
  name: string;
  guest?: true;
  agents: string[];
}
