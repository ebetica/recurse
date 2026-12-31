/**
 * Hook runs never drop failures silently (#3834): empty `.catch` callbacks and
 * `catch {}` blocks in hooks code must log or carry a `//` comment saying why.
 */
import ts from "typescript";

const SCOPE = [
  "src/extensions/plugins/hooks/",
  "src/agents/durable/host/host.ts",
  "src/agents/durable/host/registry.ts",
  "src/web/hooks_settings.ts",
];

const silentBody = (body: ts.Node, source: ts.SourceFile) =>
  (ts.isBlock(body) &&
    body.statements.length === 0 &&
    !body.getText(source).includes("//")) ||
  (ts.isIdentifier(body) && body.text === "undefined") ||
  (ts.isVoidExpression(body) && ts.isNumericLiteral(body.expression));

/** Error lines for silent catches without a log call or a comment. */
export function checkFiles(
  files: readonly { file: string; text: string }[],
): string[] {
  return files.flatMap(({ file, text }) => {
    if (!SCOPE.some((path) => file.startsWith(path))) return [];
    if (file.endsWith(".test.ts")) return [];
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    const lines = text.split("\n");
    const errors: string[] = [];
    const report = (at: ts.Node) => {
      const line = source.getLineAndCharacterOfPosition(
        at.getStart(source),
      ).line;
      if (
        lines[line]?.includes("//") ||
        lines[line - 1]?.trim().startsWith("//")
      )
        return;
      errors.push(
        `${file}:${line + 1}: this catch drops the failure silently; log it ` +
          '(e.g. this.options.log("hook_failed", { error })), or add a `//` comment ' +
          "on this line, the line above or inside the block saying who already reported it",
      );
    };
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "catch" &&
        node.arguments.length === 1
      ) {
        const callback = node.arguments[0]!;
        if (
          (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) &&
          silentBody(callback.body, source)
        )
          report(node.expression.name);
      }
      if (
        ts.isCatchClause(node) &&
        node.block.statements.length === 0 &&
        !node.block.getText(source).includes("//")
      )
        report(node);
      ts.forEachChild(node, visit);
    };
    visit(source);
    return errors;
  });
}
