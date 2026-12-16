// Structure is local; syntax colours stay in the shared worker.
import { EditorState, type Extension } from "@codemirror/state";
import { foldService, indentUnit } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";

const languages: Record<string, string> = {
  ts: "TypeScript",
  tsx: "TypeScript React",
  js: "JavaScript",
  jsx: "JavaScript React",
  py: "Python",
  rb: "Ruby",
  sh: "Shell",
  bash: "Shell",
  zsh: "Shell",
  rs: "Rust",
  go: "Go",
  c: "C",
  h: "C",
  cpp: "C++",
  hpp: "C++",
  cs: "C#",
  java: "Java",
  sql: "SQL",
  yaml: "YAML",
  yml: "YAML",
  json: "JSON",
  html: "HTML",
  htm: "HTML",
  css: "CSS",
  scss: "SCSS",
  xml: "XML",
  vue: "Vue",
  php: "PHP",
  toml: "TOML",
  kt: "Kotlin",
  swift: "Swift",
  lua: "Lua",
  r: "R",
  ini: "INI",
  diff: "Diff",
  md: "Markdown",
};

const foldIndent = foldService.of(({ doc }, from, to) => {
  const line = doc.lineAt(from);
  const depth = line.text.search(/\S/);
  if (depth < 0) return null;
  let end = to;
  for (let n = line.number + 1; n <= doc.lines; n++) {
    const next = doc.line(n);
    const indent = next.text.search(/\S/);
    if (indent < 0) continue;
    if (indent <= depth) break;
    end = next.to;
  }
  return end > to ? { from: to, to: end } : null;
});

export function language(path: string, text: string) {
  const ext = path
    .split(".")
    .at(-1)!
    .toLowerCase()
    .replace(/^[cm]([jt]s)$/, "$1");
  const name = Object.hasOwn(languages, ext) ? languages[ext] : "Plain text";
  const widths = text.slice(0, 16384).match(/^[ \t]+(?=\S)/gm) ?? [];
  const tabs =
    widths.filter((w) => w.startsWith("\t")).length > widths.length / 2;
  const width =
    widths.length && widths.every((w) => w.length % 4 === 0) ? 4 : 2;
  const extensions: Extension[] = [
    indentUnit.of(tabs ? "\t" : " ".repeat(width)),
    EditorState.tabSize.of(tabs ? 4 : width),
  ];
  if (/^[jt]sx?$/.test(ext))
    extensions.push(
      javascript({ typescript: ext.startsWith("t"), jsx: ext.endsWith("x") }),
    );
  else {
    const line = /^(py|sh|bash|zsh|rb|yaml|yml|toml|r)$/.test(ext)
      ? "#"
      : /^(sql|lua)$/.test(ext)
        ? "--"
        : /^(go|rs|java|cpp|hpp|c|h|cs|php|kt|swift|scss)$/.test(ext)
          ? "//"
          : null;
    const block = /^(html?|xml|vue)$/.test(ext)
      ? { open: "<!--", close: "-->" }
      : ext === "css"
        ? { open: "/*", close: "*/" }
        : null;
    extensions.push(foldIndent);
    if (line || block)
      extensions.push(
        EditorState.languageData.of(() => [
          { commentTokens: line ? { line } : { block } },
        ]),
      );
  }
  return { name, indent: tabs ? "Tabs" : `Spaces: ${width}`, extensions };
}
