// Lookbehinds stay bounded: an unbounded quantifier in (?<= or (?<! rescans the
// text behind every position, quadratic on long input (see CREDENTIAL_TOKEN_RE
// in src/tool_projection/redaction.ts). Reads regex, string and template literals.
import ts from "typescript";

const ALLOW = "lookbehind-check: allow";

/** Indexes of lookbehinds in a regex source holding *, + or {n,}. */
function unboundedLookbehinds(pattern: string): number[] {
  const found: number[] = [];
  const open: Array<{ at: number; behind: boolean }> = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
      continue;
    }
    if (c === "[") inClass = true;
    else if (c === "(") {
      const behind = /^\(\?<[=!]/.test(pattern.slice(i, i + 4));
      open.push({ at: i, behind });
    } else if (c === ")") open.pop();
    else if (
      (c === "*" ||
        c === "+" ||
        (c === "{" && /^\{\d+,\}/.test(pattern.slice(i)))) &&
      pattern[i - 1] !== "("
    ) {
      const behind = open.findLast((group) => group.behind);
      if (behind && !found.includes(behind.at)) found.push(behind.at);
    }
  }
  return found;
}

function literalText(node: ts.Node, source: ts.SourceFile): string | null {
  if (ts.isRegularExpressionLiteral(node)) return node.text;
  const raw =
    !!node.parent &&
    ts.isTaggedTemplateExpression(node.parent) &&
    node.parent.tag.getText(source) === "String.raw";
  if (ts.isStringLiteral(node)) return node.text;
  if (ts.isNoSubstitutionTemplateLiteral(node))
    return raw ? (node.rawText ?? node.text) : node.text;
  if (ts.isTemplateExpression(node)) {
    const piece = (part: ts.TemplateLiteralLikeNode) =>
      raw ? (part.rawText ?? part.text) : part.text;
    return (
      piece(node.head) +
      node.templateSpans.map((span) => `x${piece(span.literal)}`).join("")
    );
  }
  return null;
}

/** Error lines for unbounded lookbehinds in the given files. */
export function checkFiles(
  files: readonly { file: string; text: string }[],
): string[] {
  return files.flatMap(({ file, text }) => {
    if (!text.includes("(?<")) return [];
    const lines = text.split("\n");
    const source = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
    );
    const errors: string[] = [];
    const visit = (node: ts.Node) => {
      const pattern = literalText(node, source);
      if (pattern?.includes("(?<") && unboundedLookbehinds(pattern).length) {
        const line = source.getLineAndCharacterOfPosition(
          node.getStart(source),
        ).line;
        if (!`${lines[line - 1]}${lines[line]}`.includes(ALLOW))
          errors.push(
            `${file}:${line + 1}: a lookbehind holds *, + or {n,}; match the prefix forward in a capture group or bound it`,
          );
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return errors;
  });
}
