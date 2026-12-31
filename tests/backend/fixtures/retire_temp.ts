import { rmdir } from "node:fs/promises";
import { retire, sweep } from "../../../src/utils/trash";

export async function retireTemp(root: string) {
  const trash = `${root}.trash`;
  if (!retire(root, trash)) return;
  sweep(trash, 1);
  await rmdir(trash);
}
