/** Agent links in `location.hash` are read only in web/deep-link.ts and
 * web/agent-history.ts (#3970): phone navigation can drop `#agent=` before
 * boot runs. Flags `location.hash` fed to readAgentLink or `.get("agent")`. */
import ts from "typescript";

const OWNERS = new Set(["web/deep-link.ts", "web/agent-history.ts"]);

const isLocationHash = (node: ts.Node) =>
  ts.isPropertyAccessExpression(node) &&
  node.name.text === "hash" &&
  /(?:^|\.)location$/.test(node.expression.getText());

/** Whether `call` is readAgentLink(...) or <params>.get("agent"). */
function readsAgentLink(call: ts.CallExpression): boolean {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text === "readAgentLink";
  const [first] = call.arguments;
  return (
    ts.isPropertyAccessExpression(callee) &&
    callee.name.text === "get" &&
    !!first &&
    ts.isStringLiteral(first) &&
    first.text === "agent"
  );
}

/** Error lines for agent-link reads of `location.hash` outside the owners. */
export function checkFiles(
  files: readonly { file: string; text: string }[],
): string[] {
  return files.flatMap(({ file, text }) => {
    if (!file.startsWith("web/") || OWNERS.has(file)) return [];
    if (!file.endsWith(".ts") || /^web\/(?:dist|vendor)\//.test(file))
      return [];
    if (!text.includes("location.hash")) return [];
    const source = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
    );
    const errors: string[] = [];
    const visit = (node: ts.Node) => {
      if (isLocationHash(node)) {
        for (let at = node.parent; at && !ts.isStatement(at); at = at.parent)
          if (ts.isCallExpression(at) && readsAgentLink(at)) {
            const line =
              source.getLineAndCharacterOfPosition(node.getStart(source)).line +
              1;
            errors.push(
              `${file}:${line}: read the agent link through web/agent-history.ts (bootAgentLink); phone navigation can change location.hash before boot runs (#3970)`,
            );
            break;
          }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return errors;
  });
}
