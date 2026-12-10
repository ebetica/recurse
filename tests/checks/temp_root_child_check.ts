/**
 * The startup sweep retires unknown instance temp children (#3993 lost
 * dependencies). Fixed-name children must come from INSTANCE_TEMP_KEEP.
 */
import ts from "typescript";

const JOINS = new Set(["join", "pythonPathJoin", "resolve"]);
const INSTANCE = /(?:INSTANCE_DIR|^tempInstance|^runtimeInstance)$/;

const isInstance = (node: ts.Expression) =>
  (ts.isIdentifier(node) && INSTANCE.test(node.text)) ||
  (ts.isPropertyAccessExpression(node) && INSTANCE.test(node.name.text)) ||
  (ts.isTemplateExpression(node) && node.head.text.startsWith("recurse-"));

/** Error lines for literal children joined onto the instance temp folder. */
export function checkFiles(
  files: readonly { file: string; text: string }[],
): string[] {
  return files.flatMap(({ file, text }) => {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    const errors: string[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        JOINS.has(node.expression.text)
      ) {
        const at = node.arguments.findIndex(isInstance);
        const child = node.arguments[at + 1];
        if (at >= 0 && child && ts.isStringLiteralLike(child))
          errors.push(
            `${file}:${source.getLineAndCharacterOfPosition(child.getStart(source)).line + 1}: ` +
              `fixed-name child "${child.text}" of the instance temp folder must come from INSTANCE_TEMP_KEEP, or the startup sweep retires it`,
          );
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return errors;
  });
}
