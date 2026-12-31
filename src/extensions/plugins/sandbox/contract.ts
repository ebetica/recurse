// Sandbox tells Questions which requested folders still need permission.
import { part, type Agent } from "recurse/plugin";

export type FolderRequest = (paths: string[]) => Promise<string[]>;
export const requestFolders =
  part<(agent: Agent) => FolderRequest | undefined>("questions.folders");
