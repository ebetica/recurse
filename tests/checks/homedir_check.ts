// Bun reads homedir() once at startup, ignoring a later HOME (#4069): src/
// writes `process.env.HOME || homedir()`, or explains a deliberate startup
// home in a `// startup-home: why` line above the call. Renamed imports and
// homedir passed as a value are not caught.
import ts from "typescript";

const isHomedir = (node: ts.Expression) =>
  (ts.isIdentifier(node) && node.text === "homedir") ||
  (ts.isPropertyAccessExpression(node) && node.name.text === "homedir");

const isFallback = (node: ts.Node, source: ts.SourceFile) =>
  ts.isBinaryExpression(node.parent) &&
  node.parent.right === node &&
  node.parent.left.getText(source).includes("HOME") &&
  (node.parent.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
    node.parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken);

/** Error lines for homedir() calls that are neither a HOME fallback nor explained. */
export function checkFiles(
  files: readonly { file: string; text: string }[],
): string[] {
  return files.flatMap(({ file, text }) => {
    if (!text.includes("homedir")) return [];
    const source = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
    );
    const lines = text.split("\n");
    const errors: string[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        isHomedir(node.expression) &&
        !isFallback(node, source)
      ) {
        const line = source.getLineAndCharacterOfPosition(
          node.getStart(source),
        ).line;
        if (!/\/\/ startup-home: \S/.test(lines[line - 1] ?? ""))
          errors.push(
            `${file}:${line + 1}: homedir() ignores a changed HOME; write ` +
              "`process.env.HOME || homedir()`, or explain a deliberate startup home with `// startup-home: why` on the line above",
          );
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return errors;
  });
}
