// The browser reaches the server through call() and src/shared/api's route
// list. A file's count of other "/api/" path strings can only go down; the
// baseline records today's counts. static.ts runs it.
import ts from "typescript";
import baseline from "./browser_api_paths_baseline.json";

const LISTED_KEY = /^(?:GET|POST|PUT|PATCH|DELETE) \/api\//;

/** "/api/" path strings in one file: literals and template pieces. */
function count(file: string, text: string): number {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  let found = 0;
  const visit = (node: ts.Node) => {
    if (
      (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) &&
      node.text.includes("/api/") &&
      !LISTED_KEY.test(node.text) &&
      !ts.isImportDeclaration(node.parent) &&
      !ts.isExportDeclaration(node.parent)
    )
      found++;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Current counts by file, for files that have any. */
function apiPathCounts(
  files: readonly { file: string; text: string }[],
): Record<string, number> {
  return Object.fromEntries(
    files
      .map(({ file, text }) => [file, count(file, text)] as const)
      .filter(([, found]) => found > 0),
  );
}

/** One error per file whose count differs from its baseline. */
export function checkFiles(
  files: readonly { file: string; text: string }[],
  allowed: Readonly<Record<string, number>> = baseline,
): string[] {
  const counts = apiPathCounts(files);
  return [...new Set([...Object.keys(counts), ...Object.keys(allowed)])]
    .sort()
    .flatMap((file) => {
      const found = counts[file] ?? 0;
      const limit = allowed[file] ?? 0;
      if (found > limit)
        return [
          `${file}: ${found} "/api/" path strings, baseline ${limit}; call the server with call() and a route on src/shared/api's list`,
        ];
      if (found < limit)
        return [
          `${file}: ${found} "/api/" path strings; lower its baseline in tests/checks/browser_api_paths_baseline.json from ${limit}`,
        ];
      return [];
    });
}
