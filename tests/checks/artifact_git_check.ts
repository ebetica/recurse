/**
 * Artifact code runs git only through the plugin's store/git.ts, whose
 * runGit pins the repository and config checks (#3769, #3774).
 */
import ts from "typescript";

const DIR = "src/extensions/plugins/artifacts/";
const OWNER = "src/extensions/plugins/artifacts/artifacts/store/git.ts";

const isGit = (node: ts.Node | undefined) =>
  node !== undefined &&
  ts.isStringLiteralLike(node) &&
  /^git(?:\s|$)/.test(node.text);

/** Error lines for `"git"` as a call's or argv array's first element. */
export function checkFiles(
  files: readonly { file: string; text: string }[],
): string[] {
  return files.flatMap(({ file, text }) => {
    if (
      file === OWNER ||
      !(file.startsWith(DIR) || file.startsWith("src/artifacts/"))
    )
      return [];
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    const errors: string[] = [];
    const visit = (node: ts.Node) => {
      if (
        (ts.isCallExpression(node) && isGit(node.arguments[0])) ||
        (ts.isArrayLiteralExpression(node) && isGit(node.elements[0]))
      )
        errors.push(
          `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ` +
            "run artifact git through runGit or spawnGit in store/git.ts, or it skips the pinned .git and config checks",
        );
      ts.forEachChild(node, visit);
    };
    visit(source);
    return errors;
  });
}
