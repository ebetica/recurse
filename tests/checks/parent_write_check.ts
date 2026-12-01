/**
 * A record's `parent` changes only inside a lifecycle `guard`/`guardAsync`
 * callback, so a move cannot race a create, reap or move (#3741).
 */
import ts from "typescript";

const GUARDS = new Set(["guard", "guardAsync"]);
const ASSIGN = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
]);

/** `x.parent` or `x["parent"]` on anything but `this`. */
const parentOf = (node: ts.Expression) =>
  (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
  node.expression.kind !== ts.SyntaxKind.ThisKeyword &&
  (ts.isPropertyAccessExpression(node)
    ? node.name.text === "parent"
    : ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === "parent");

/** Load defaults fill a record no other code has seen yet. */
const ALLOWED = new Set(["src/agents/storage/conversation_store.ts"]);

/** Error lines for unguarded `x.parent`/`x["parent"]` `=`, `??=`, `||=`, `&&=`. */
export function checkFiles(
  files: readonly { file: string; text: string }[],
): string[] {
  return files.flatMap(({ file, text }) => {
    if (
      ALLOWED.has(file) ||
      !/(?:\.parent|\[["'`]parent["'`]\])\s*(?:\?\?|\|\||&&)?=[^=]/.test(text)
    )
      return [];
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    const errors: string[] = [];
    const visit = (node: ts.Node, guarded: boolean) => {
      if (
        ts.isBinaryExpression(node) &&
        ASSIGN.has(node.operatorToken.kind) &&
        parentOf(node.left) &&
        !guarded
      )
        errors.push(
          `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ` +
            "change a conversation's parent only inside a lifecycle.guard/guardAsync callback, or a concurrent move can create a cycle",
        );
      const guard =
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        GUARDS.has(node.expression.name.text);
      ts.forEachChild(node, (child) =>
        visit(
          child,
          guarded ||
            (guard &&
              (ts.isArrowFunction(child) || ts.isFunctionExpression(child))),
        ),
      );
    };
    visit(source, false);
    return errors;
  });
}
