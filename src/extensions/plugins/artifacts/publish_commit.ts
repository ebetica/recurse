// Artifact post-commit entry point: publish the saved commit, then check apps and slides.
// The hook derives ownership from its repository, not the calling agent.
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  ArtifactError,
  fileBytes,
  get,
  publish,
  type AppPage,
} from "./artifacts";
import { checkPage, checkSlides } from "./artifacts/index";
import { saveSourceMap } from "./artifact_source_map";
import { artifactWorkingPath, SLIDES_ENTRY } from "./contract";

function errorPayload(error: ArtifactError) {
  return {
    code: error.name.replace(/^Artifact/u, "").toLowerCase(),
    message: error.message,
  };
}
function emit(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function publishCommit(path: string): Promise<void> {
  const repo = resolve(path);
  const owner = basename(dirname(repo));
  const id = basename(repo);
  const artifactsDir = dirname(dirname(repo));
  let build: AppPage | null = null;
  const context = {
    artifactsDir,
    trashDir: join(dirname(artifactsDir), "trash"),
  };
  const previous = await get(context, owner, id).then(
    (record) => record.version,
    () => null,
  );
  const published = await publish(context, owner, id, {
    committed: true,
    onBuild: (page) => {
      build = page;
    },
  });
  const page = build as AppPage | null;
  // Without the map, a later error in the pane names only the built page's line.
  if (page && published.version)
    await saveSourceMap(context, owner, id, published.version, page).catch(
      () => undefined,
    );
  const file = (path: string, version: string | null) =>
    fileBytes(context, owner, id, path, { version });
  const outDir = join(tmpdir(), `artifact-check-${id}`);
  const check = page
    ? () => checkPage(page.html, page.sourceMap, outDir)
    : published.kind === "slides"
      ? async () =>
          checkSlides(
            (await file(SLIDES_ENTRY, published.version))[1].toString(),
            previous &&
              (await file(SLIDES_ENTRY, previous).then(
                ([, body]) => body.toString(),
                () => null,
              )),
            (path) => file(path, published.version),
            outDir,
          )
      : null;
  emit({
    command: "publish",
    id,
    title: published.title,
    version: published.version,
    path: artifactWorkingPath(owner, id),
    link: `[${String(published.title).replace(/[[\]<>\\]/g, "\\$&")}](#artifact=${id})`,
    ...(check ? { checking: true } : {}),
  });
  if (check) {
    const head = { command: "check", id, version: published.version };
    try {
      emit({ ...head, ...(await check()) });
    } catch (error) {
      emit({
        ...head,
        ok: false,
        error:
          error instanceof ArtifactError
            ? errorPayload(error)
            : {
                code: "check",
                message: `the ${page ? "page" : "deck"} could not be checked`,
              },
      });
    }
  }
}

async function publishFromHook() {
  try {
    if (process.argv.length !== 3) throw new Error("expected repository path");
    await publishCommit(process.argv[2]!);
  } catch (error) {
    process.stderr.write(
      `${JSON.stringify({ ok: false, error: error instanceof ArtifactError ? errorPayload(error) : { code: "internal", message: "artifact publication failed" } })}\n`,
    );
    process.exitCode = 1;
  }
}

await publishFromHook();
