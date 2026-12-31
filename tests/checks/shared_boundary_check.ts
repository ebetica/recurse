// web/ imports src/ only via src/shared/, which imports no other src/, web/
// or server-only module. Only browser plugins can import page APIs from src/.
// Type-only imports count. Tests may import both sides.
import { builtinModules } from "node:module";
import { posix, relative } from "node:path";
import ts from "typescript";

const SHARED = "src/shared/";
const serverOnly = (specifier: string) =>
  /^(?:node:|bun$|bun:|@earendil-works\/pi-|@ff-labs\/pi-)/.test(specifier) ||
  builtinModules.includes(specifier);
const under = (path: string, ...roots: string[]) =>
  roots.some((root) => path === root || path.startsWith(`${root}/`));

/** Why `file` may not import `specifier`, or undefined when it may. */
function violation(file: string, specifier: string): string | undefined {
  const target = specifier.startsWith(".")
    ? posix.normalize(posix.join(posix.dirname(file), specifier))
    : specifier.startsWith("recurse/")
      ? relative(process.cwd(), Bun.resolveSync(specifier, process.cwd()))
      : undefined;
  const shared = "src/extensions/plugins/shared/";
  const page = /^src\/extensions\/plugins\/[^/]+\/web[./-]/.test(file);
  if (target?.startsWith(shared + "web/") && !page)
    return "only plugin pages can import page modules";
  if (target?.startsWith(shared + "server/") && page)
    return "plugin pages cannot import server modules";
  if (file.startsWith(SHARED)) {
    if (serverOnly(specifier))
      return "src/shared/ cannot use server-only modules";
    if (target && !target.startsWith(SHARED) && under(target, "src", "web"))
      return "src/shared/ imports only from src/shared/";
  } else if (under(file, "web")) {
    if (target && under(target, "src") && !target.startsWith(SHARED))
      return "web/ imports src/ only through src/shared/";
  } else if (under(file, "src", "tools", "scripts")) {
    if (target && under(target, "web") && !file.startsWith(shared + "web/"))
      return "server code cannot import web/; move shared code to src/shared/";
  }
  return undefined;
}

/** One error per import that crosses the browser/server boundary. */
export function checkFiles(
  files: readonly { file: string; text: string }[],
): string[] {
  return files.flatMap(({ file, text }) => {
    return ts
      .preProcessFile(text, true, true)
      .importedFiles.flatMap(({ fileName, pos }) => {
        const reason = violation(file, fileName);
        if (!reason) return [];
        const line = text.slice(0, pos).split("\n").length;
        return [`${file}:${line}: imports "${fileName}"; ${reason}`];
      });
  });
}
