// `recurse export` and `recurse import` argument handling and summaries.
import { isAbsolute, resolve } from "node:path";
import { exportInstance } from "./export";
import { TransferError } from "./files";
import { importInstance, type ImportPlan } from "./import";

const TRANSFER_HELP = `usage: recurse export [--out FILE] [--name NAME]
       recurse import ARCHIVE [--apply] [--settings]

export  write this instance's agents, memories, uploads, agent hooks and
        Artifacts to one tar file (default recurse-export.tar). The server
        must be stopped; agents in the deleted bin are left out, but their
        Artifacts are included. An older version of Recurse imports the
        archive without those Artifacts and doesn't say so. Sign-ins, keys
        and mcp.json are never included. --name sets the source name
        imported agents are tagged with (default: the app name).
import  read an archive into this instance. The server must be stopped.
        Without --apply it only prints what would happen. Imported trees
        arrive idle and top-level, tagged imported-<source>. --settings
        also copies themes, the sidebar script and effort levels.

The data folder is CHAT_DATA_DIR (or .recurse-data beside this checkout).
Relative paths are relative to the folder you ran ./recurse from.
`;

function fail(message: string): never {
  throw new TransferError(message);
}

function summary(plan: ImportPlan): string {
  const lines = [
    `Source: ${plan.source} (tag ${plan.tag})`,
    `Conversations: ${plan.conversations.length}`,
  ];
  if (plan.done.length)
    lines.push(`Already imported from this archive: ${plan.done.join(", ")}`);
  if (plan.clashes.length)
    lines.push(`Already here (refused): ${plan.clashes.join(", ")}`);
  if (plan.hooks.length)
    lines.push(
      "Agent hook files (code that runs here):",
      ...plan.hooks.map((h) => `  ${h}`),
    );
  for (const [from, to] of plan.renamedMemories)
    lines.push(`Global memory ${from} clashes; imported as ${to}`);
  if (plan.settings.length) lines.push(`Settings: ${plan.settings.join(", ")}`);
  if (plan.applied) lines.push("Imported.");
  else if (!plan.clashes.length)
    lines.push("Dry run: nothing was written. Add --apply to import.");
  return `${lines.join("\n")}\n`;
}

/** Run `export` or `import`; returns the exit status. */
export async function runTransfer(
  command: "export" | "import",
  argv: readonly string[],
  dataDir: string,
  defaultName: string,
): Promise<number> {
  const base = process.env.RECURSE_CALLER_CWD || process.cwd();
  const path = (value: string) =>
    isAbsolute(value) ? value : resolve(base, value);
  const out = (text: string) => process.stdout.write(text);
  try {
    if (argv.includes("-h") || argv.includes("--help")) {
      out(TRANSFER_HELP);
      return 0;
    }
    if (command === "export") {
      let file = "recurse-export.tar";
      let name = defaultName;
      for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]!;
        if ((arg === "--out" || arg === "--name") && argv[i + 1] !== undefined)
          arg === "--out" ? (file = argv[++i]!) : (name = argv[++i]!);
        else fail(`unrecognized argument: ${arg}\n${TRANSFER_HELP}`);
      }
      const manifest = await exportInstance({
        dataDir,
        out: path(file),
        name,
        log: (line) => out(`${line}\n`),
      });
      out(
        `Wrote ${path(file)}: ${Object.entries(manifest.counts)
          .map(([k, v]) => `${v} ${k}`)
          .join(", ")}.\n`,
      );
      return 0;
    }
    let archive: string | null = null;
    let apply = false;
    let settings = false;
    for (const arg of argv) {
      if (arg === "--apply") apply = true;
      else if (arg === "--settings") settings = true;
      else if (!arg.startsWith("-") && archive === null) archive = arg;
      else fail(`unrecognized argument: ${arg}\n${TRANSFER_HELP}`);
    }
    if (archive === null) fail(`missing ARCHIVE\n${TRANSFER_HELP}`);
    out(
      summary(
        await importInstance({
          dataDir,
          archive: path(archive),
          apply,
          settings,
          log: (line) => out(`${line}\n`),
        }),
      ),
    );
    return 0;
  } catch (error) {
    if (!(error instanceof TransferError)) throw error;
    const plan = (error as { plan?: ImportPlan }).plan;
    if (plan) out(summary(plan));
    process.stderr.write(`recurse ${command}: ${error.message}\n`);
    return 1;
  }
}
