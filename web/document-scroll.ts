// Follow document fragments without moving the surrounding conversation.
export const foldedBy = new WeakMap<Element, HTMLButtonElement>();

/** GitHub-style heading names, including collisions with earlier suffixes. */
function documentHeadingTargets(root: HTMLElement): Map<string, HTMLElement> {
  const targets = new Map<string, HTMLElement>();
  for (const heading of root.querySelectorAll<HTMLElement>(
    "h1,h2,h3,h4,h5,h6",
  )) {
    const base = (heading.textContent || "")
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}_\s-]/gu, "")
      .trim()
      .replace(/\s/g, "-");
    let slug = base;
    for (let suffix = 1; targets.has(slug); suffix++)
      slug = `${base}-${suffix}`;
    targets.set(slug, heading);
  }
  return targets;
}

export function openDocumentFolds(target: Element): void {
  for (let depth = 0; depth < 6; depth++) {
    const folded = target.closest(".doc-folded");
    if (!folded) break;
    let parent = folded.previousElementSibling;
    while (parent?.classList.contains("doc-folded"))
      parent = parent.previousElementSibling;
    const button =
      foldedBy.get(folded) ??
      parent?.querySelector<HTMLButtonElement>(
        ':scope > .doc-fold[aria-expanded="false"]',
      );
    if (!button) break;
    button.click();
  }
  target
    .closest(".doc-toggle-body")
    ?.previousElementSibling?.querySelector<HTMLButtonElement>(
      '.doc-fold[aria-expanded="false"]',
    )
    ?.click();
}

/** Scroll only the opened document's scroller, never the app or chat. */
export function scrollDocumentFragment(
  root: HTMLElement,
  fragment: string,
  fallbackToTop = false,
): boolean {
  if (!fragment && !fallbackToTop) return false;
  let name = "";
  try {
    name = decodeURIComponent(fragment.replace(/^#/, ""));
  } catch {}
  const explicit = name
    ? [...root.querySelectorAll<HTMLElement>("[id], a[name]")].find(
        (element) =>
          element.id === name || element.getAttribute("name") === name,
      )
    : undefined;
  const target =
    explicit ||
    (name ? documentHeadingTargets(root).get(name) : null) ||
    (fallbackToTop || fragment === "#" ? root : null);
  if (!target) return false;
  openDocumentFolds(target);
  requestAnimationFrame(() => {
    if (!target.isConnected) return;
    let scroller: HTMLElement | null = root;
    while (
      scroller &&
      !/auto|scroll/.test(getComputedStyle(scroller).overflowY)
    )
      scroller = scroller.parentElement;
    if (!scroller) return;
    scroller.scrollTop += Math.floor(
      target.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top -
        scroller.clientTop -
        (parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0),
    );
  });
  return true;
}
