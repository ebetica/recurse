/**
 * Every animation name the web UI uses is defined by an @keyframes rule; a
 * missing rule silently disables the animation. tests/checks/static.ts runs it.
 */
import { cssView } from "./radius_check.ts";

const KEYFRAMES = /@keyframes\s+([\w-]+)/g;
const ANIMATION =
  /(?<![\w-])(?:(["'`]?)(animation(?:Name)?)\1\s*[:=]\s*["'`]([^"'`]*)|(animation(?:-name)?)\s*:\s*([^;}"'`]+))/gi;
const KEYWORDS = new Set([
  "none",
  "initial",
  "inherit",
  "unset",
  "revert",
  "infinite",
  "normal",
  "reverse",
  "alternate",
  "alternate-reverse",
  "forwards",
  "backwards",
  "both",
  "running",
  "paused",
  "linear",
  "ease",
  "ease-in",
  "ease-out",
  "ease-in-out",
  "step-start",
  "step-end",
]);

/** Names an animation value refers to, skipping keywords, times and functions. */
function names(property: string, value: string): string[] {
  const plain = value.replace(/[\w-]+\([^()]*\)/g, " ");
  return plain.split(",").flatMap((item) =>
    item
      .trim()
      .split(/\s+/)
      .filter(
        (word) =>
          /^-?[a-z_][\w-]*$/i.test(word) &&
          !word.startsWith("--") &&
          !KEYWORDS.has(word.toLowerCase()),
      )
      .slice(0, /name$/i.test(property) ? undefined : 1),
  );
}

/** Error lines for animation names no file defines with @keyframes. */
export function checkFiles(
  files: readonly { file: string; text: string }[],
): string[] {
  const views = files.map(({ file, text }) => ({ file, view: cssView(text) }));
  const defined = new Set<string>();
  for (const { view } of views)
    for (const [, name] of view.matchAll(KEYFRAMES)) defined.add(name!);
  const errors: string[] = [];
  for (const { file, view } of views)
    for (const match of view.matchAll(ANIMATION)) {
      const property = match[2] ?? match[4]!;
      for (const name of names(property, match[3] ?? match[5]!))
        if (!defined.has(name))
          errors.push(
            `${file}:${view.slice(0, match.index).split("\n").length}: animation ${name} has no @keyframes ${name}`,
          );
    }
  return errors;
}
