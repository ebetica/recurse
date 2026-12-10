/**
 * No tool may be named after a RENAMED_TOOLS key: its calls would be silently
 * rewritten to another tool. static.ts runs it.
 */
import ts from "typescript";
import { RENAMED_TOOLS } from "../../src/permissions/renamed_tools.ts";

/** Error lines for `defineTool({ name })` values that are RENAMED_TOOLS keys. */
export function checkFiles(
  files: readonly { file: string; text: string }[],
): string[] {
  const constants = new Map<string, string>();
  for (const { text } of files)
    for (const match of text.matchAll(/\bconst (\w+) = "([^"]*)"/g))
      constants.set(match[1]!, match[2]!);
  return files.flatMap(({ file, text }) => {
    if (!text.includes("defineTool(")) return [];
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    const errors: string[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        node.expression.getText(source) === "defineTool" &&
        node.arguments[0] &&
        ts.isObjectLiteralExpression(node.arguments[0])
      )
        for (const property of node.arguments[0].properties) {
          if (
            !ts.isPropertyAssignment(property) ||
            property.name.getText(source) !== "name"
          )
            continue;
          const value = property.initializer;
          const name = ts.isStringLiteral(value)
            ? value.text
            : ts.isIdentifier(value)
              ? constants.get(value.text)
              : undefined;
          if (name !== undefined && Object.hasOwn(RENAMED_TOOLS, name))
            errors.push(
              `${file}:${source.getLineAndCharacterOfPosition(property.getStart(source)).line + 1}: ` +
                `tool name "${name}" is a RENAMED_TOOLS key; its calls would be rewritten to "${RENAMED_TOOLS[name]}"`,
            );
        }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return errors;
  });
}
