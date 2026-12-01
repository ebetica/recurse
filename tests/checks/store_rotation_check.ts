/**
 * `withStores` calls pass `rotation = true` (#3744) unless the operation only
 * opens the store: `() => rt.openWorkerSqliteStorage(...)`.
 */
import ts from "typescript";

/** Its withStores is host.ts's wrapper, which always passes true. */
const ALLOWED = new Set(["src/agents/durable/archive.ts"]);

const opensOnly = (node: ts.Expression | undefined) =>
  node !== undefined &&
  ts.isArrowFunction(node) &&
  ts.isCallExpression(node.body) &&
  ts.isPropertyAccessExpression(node.body.expression) &&
  node.body.expression.name.text === "openWorkerSqliteStorage";

/** Error lines for rotation `withStores` calls without a literal `true`. */
export function checkFiles(
  files: readonly { file: string; text: string }[],
): string[] {
  return files.flatMap(({ file, text }) => {
    if (ALLOWED.has(file) || !text.includes(".withStores(")) return [];
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    const errors: string[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "withStores" &&
        node.arguments[2]?.kind !== ts.SyntaxKind.TrueKeyword &&
        !opensOnly(node.arguments[1])
      )
        errors.push(
          `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ` +
            "pass rotation = true to withStores when the operation may move or retire stores, or search readers skip the rotation fence",
        );
      ts.forEachChild(node, visit);
    };
    visit(source);
    return errors;
  });
}
