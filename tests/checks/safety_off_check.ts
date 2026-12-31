/** Reads of recurse.safety's `off` stay in the tool gate (paired with the
 * record via safetyOffAllowed), admission, the writer and display, so review
 * is skipped only while record and document agree at one revision. */
import ts from "typescript";

const OWNER = "src/safety/durable.ts";

/** Owner functions: the writer, admission and display readers. */
const OWNER_FUNCTIONS = new Set([
  "setSafetyReviewOff",
  "submitReviewed",
  "safetyReviewOff",
  "safetyOffRevision",
  "safetyReviewUnavailable",
]);

/** Display readers. */
const DISPLAY_READERS = new Set(["safetyReviewOff", "safetyOffRevision"]);
/** Live row (paired by safetyOffActive), re-export, restoreRecordedOn (ON). */
const DISPLAY_CALLERS = new Set([
  "src/agents/durable/follow.ts",
  "src/agents/durable/host/runtime.ts",
  "src/agents/durable/host/open.ts",
]);

const line = (source: ts.SourceFile, node: ts.Node) =>
  source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

/** The top-level function declaration around `node`, if any. */
function functionName(node: ts.Node): string | undefined {
  for (let at = node.parent; at; at = at.parent)
    if (ts.isFunctionDeclaration(at) && ts.isSourceFile(at.parent))
      return at.name?.text;
  return undefined;
}

/** The `if` whose condition is an `&&` chain with `node` as one conjunct. */
function conjunctOf(node: ts.Node): ts.IfStatement | undefined {
  let at = node;
  while (
    ts.isParenthesizedExpression(at.parent) ||
    (ts.isBinaryExpression(at.parent) &&
      (at.parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        (at.parent.left === at &&
          at.parent.operatorToken.kind ===
            ts.SyntaxKind.EqualsEqualsEqualsToken &&
          at.parent.right.kind === ts.SyntaxKind.TrueKeyword)))
  )
    at = at.parent;
  return ts.isIfStatement(at.parent) && at.parent.expression === at
    ? at.parent
    : undefined;
}

/** The conjuncts of an `&&` chain. */
function conjuncts(node: ts.Expression): ts.Expression[] {
  while (ts.isParenthesizedExpression(node)) node = node.expression;
  return ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    ? [...conjuncts(node.left), ...conjuncts(node.right)]
    : [node];
}

/** A read ANDed with reviewOffAllowed (the tool gate), or `!doc.off` guarding
 * only the availability display update. */
function gatedRead(node: ts.Node, source: ts.SourceFile): boolean {
  const gate = conjunctOf(node);
  if (
    gate &&
    conjuncts(gate.expression).some(
      (part) =>
        ts.isCallExpression(part) &&
        /(?:^|\.)reviewOffAllowed$/.test(part.expression.getText(source)),
    )
  )
    return true;
  const negated = node.parent;
  if (
    !ts.isPrefixUnaryExpression(negated) ||
    negated.operator !== ts.SyntaxKind.ExclamationToken
  )
    return false;
  const display = conjunctOf(negated);
  return (
    display !== undefined &&
    /^[\w.]+\.unavailable = [^;]+;?$/.test(
      display.thenStatement.getText(source).trim(),
    )
  );
}

/** A read of a property named `off`: access, element access or binding. */
function readsOff(node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node) && node.name.text === "off")
    return !(
      ts.isBinaryExpression(node.parent) &&
      node.parent.left === node &&
      node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
    );
  if (ts.isElementAccessExpression(node))
    return (
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === "off"
    );
  return (
    ts.isBindingElement(node) &&
    ts.isObjectBindingPattern(node.parent) &&
    (node.propertyName ?? node.name).getText() === "off"
  );
}

/** Error lines for reads of the safety document's `off` outside its owners. */
export function checkFiles(
  files: readonly { file: string; text: string }[],
): string[] {
  return files.flatMap(({ file, text }) => {
    const owner = file === OWNER;
    if (
      !owner &&
      !text.includes("SafetyDoc") &&
      !text.includes("recurse.safety") &&
      ![...DISPLAY_READERS].some((name) => text.includes(name))
    )
      return [];
    const source = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
    );
    const errors: string[] = [];
    const error = (node: ts.Node, message: string) =>
      errors.push(`${file}:${line(source, node)}: ${message}`);
    const visit = (node: ts.Node) => {
      if (!owner) {
        if (ts.isIdentifier(node) && node.text === "SafetyDoc")
          error(node, "read recurse.safety only in " + OWNER);
        if (ts.isStringLiteralLike(node) && node.text === "recurse.safety")
          error(node, "define recurse.safety only in " + OWNER);
        if (
          ts.isIdentifier(node) &&
          DISPLAY_READERS.has(node.text) &&
          !DISPLAY_CALLERS.has(file) &&
          !(file === "src/safety/index.ts" && ts.isExportSpecifier(node.parent))
        )
          error(
            node,
            `${node.text} is for display; decide whether review is skipped with DurableHost.safetyOffAllowed or safetyOffActive`,
          );
      } else if (
        readsOff(node) &&
        !OWNER_FUNCTIONS.has(functionName(node) ?? "") &&
        !gatedRead(node, source)
      )
        error(
          node,
          "pair a read of the safety document's off with host.reviewOffAllowed (DurableHost.safetyOffAllowed)",
        );
      ts.forEachChild(node, visit);
    };
    visit(source);
    return errors;
  });
}
