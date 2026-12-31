import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export default (recurse: any) => {
  const file = join(recurse.dataDir, "stars.json");
  const read = async (): Promise<string[]> =>
    JSON.parse(await readFile(file, "utf8").catch(() => "[]"));
  recurse.route("GET", "/stars", async () => Response.json(await read()));
  recurse.route("POST", "/stars", async (request: Request) => {
    const { id } = (await request.json()) as { id: string };
    const stars = await read();
    const next = stars.includes(id)
      ? stars.filter((star) => star !== id)
      : [...stars, id];
    await writeFile(file, JSON.stringify(next));
    return Response.json(next);
  });
};
