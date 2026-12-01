/**
 * In shells/, `x.completed = true` runs only in ShellRegistry.markCompleted,
 * so every completion wakes waitForExit callers (#3767).
 */
import ts from "typescript";

const DIR = "src/extensions/core/shells/";

/** Error lines for `completed = true` outside markCompleted. */
export function checkFiles(
  files: readonly { file: string; text: string }[],
): string[] {
  return files.flatMap(({ file, text }) => {
    if (!file.startsWith(DIR) || !text.includes(".completed")) return [];
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    const errors: string[] = [];
    const visit = (node: ts.Node, inside: boolean) => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(node.left) &&
        node.left.name.text === "completed" &&
        node.right.kind === ts.SyntaxKind.TrueKeyword &&
        !inside
      )
        errors.push(
          `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ` +
            "call ShellRegistry.markCompleted instead of setting completed = true, or exit waiters sleep until their timeout",
        );
      const method =
        ts.isMethodDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === "markCompleted";
      ts.forEachChild(node, (child) => visit(child, inside || method));
    };
    visit(source, false);
    return errors;
  });
}
