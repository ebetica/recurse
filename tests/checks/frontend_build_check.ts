/**
 * One frontend build definition (#3814): web/ is bundled only by
 * src/launcher/frontend_assets.ts, so no other `bun build` or Bun.build exists.
 */
import ts from "typescript";

const OWNER = "src/launcher/frontend_assets.ts";
const SHELL = /\bbun\s+build\b[^\n]*\bweb\//;
const FIX =
  "build web/ through `bun src/launcher/frontend_assets.ts --bundle` (`--watch` for `bun run dev`, or `bun run build`) instead";

/** Error lines for web/ builds outside frontend_assets.ts. */
export function checkFiles(
  files: readonly { file: string; text: string }[],
): string[] {
  return files.flatMap(({ file, text }) => {
    if (file === OWNER) return [];
    if (file === "package.json")
      return Object.entries(
        (JSON.parse(text).scripts ?? {}) as Record<string, string>,
      )
        .filter(([, command]) => SHELL.test(command))
        .map(
          ([name]) => `package.json: script "${name}" runs bun build; ${FIX}`,
        );
    if (!/\.[cm]?ts$/.test(file))
      return text
        .split("\n")
        .flatMap((line, index) =>
          SHELL.test(line) ? [`${file}:${index + 1}: bun build; ${FIX}`] : [],
        );
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    const errors: string[] = [];
    const strings = (node: ts.ArrayLiteralExpression) =>
      node.elements.flatMap((element) =>
        ts.isStringLiteralLike(element) ? [element.text] : [],
      );
    const visit = (node: ts.Node) => {
      const line = () =>
        source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      if (
        ts.isCallExpression(node) &&
        node.expression.getText(source) === "Bun.build" &&
        node.getText(source).includes("web")
      )
        errors.push(`${file}:${line()}: Bun.build; ${FIX}`);
      if (ts.isArrayLiteralExpression(node)) {
        const args = strings(node);
        if (
          node.elements.some(
            (element) =>
              element.getText(source) === "process.execPath" ||
              /^["'`](?:.*\/)?bun["'`]$/.test(element.getText(source)),
          ) &&
          args.includes("build") &&
          args.some((arg) => arg.startsWith("web/"))
        )
          errors.push(`${file}:${line()}: bun build of web/; ${FIX}`);
      }
      if (ts.isStringLiteralLike(node) && SHELL.test(node.text))
        errors.push(`${file}:${line()}: bun build of web/; ${FIX}`);
      ts.forEachChild(node, visit);
    };
    visit(source);
    return errors;
  });
}
