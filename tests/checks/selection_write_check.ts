/** Only web/navigation/ assigns `state.selectedId` or `state.draft`, so every
 * selection change runs the navigation steps in order. */
import ts from "typescript";

const OWNER = "web/navigation/";
const FIELDS = new Set(["selectedId", "draft"]);

const fieldName = (node: ts.Expression) =>
  ts.isPropertyAccessExpression(node)
    ? node.name.text
    : ts.isElementAccessExpression(node) &&
        ts.isStringLiteralLike(node.argumentExpression)
      ? node.argumentExpression.text
      : null;

/** `state.selectedId`, `state.draft` or their `state["…"]` forms. */
const selectionField = (node: ts.Expression) =>
  (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
  ts.isIdentifier(node.expression) &&
  node.expression.text === "state" &&
  FIELDS.has(fieldName(node) ?? "");

/** Error lines for selection writes outside web/navigation/. */
export function checkFiles(
  files: readonly { file: string; text: string }[],
): string[] {
  return files.flatMap(({ file, text }) => {
    if (!/^web\/.*\.[cm]?tsx?$/.test(file) || file.startsWith(OWNER)) return [];
    if (!text.includes("state")) return [];
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    const found: string[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
        selectionField(node.left)
      )
        found.push(
          `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ` +
            "change the open agent with navigate() from web/navigation/, which runs every navigation step in order",
        );
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  });
}
