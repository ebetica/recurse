interface PaneLoadingSurface {
  classList: Pick<DOMTokenList, "toggle">;
  setAttribute(name: string, value: string): void;
  inert: boolean;
}

const focusTargets = new WeakMap<object, HTMLElement>();

/**
 * Focus `target` now if its pane is ready, else when the pane finishes
 * loading: focus() does nothing inside an inert, loading pane body.
 */
export function focusWhenReady(
  body: HTMLElement,
  target: HTMLElement,
  ready = true,
): void {
  if (ready && !target.closest("[inert]")) {
    focusTargets.delete(body);
    target.focus({ preventScroll: true });
  } else focusTargets.set(body, target);
}

/** Drop a pending focusWhenReady request, e.g. when the pane closes. */
export function forgetFocusWhenReady(body: HTMLElement): void {
  focusTargets.delete(body);
}

export function setPaneLoading(
  element: PaneLoadingSurface,
  loading: boolean,
): void {
  element.classList.toggle("pane-loading", loading);
  element.setAttribute("aria-busy", String(loading));
  const body = element as PaneLoadingSurface & Partial<HTMLElement>;
  const parent = body.parentElement;
  const active =
    typeof document === "undefined" ? null : document.activeElement;
  const controls = parent?.querySelector<HTMLElement>(
    ".pane-powerbar-controls",
  );
  if (
    loading &&
    active &&
    (body.contains?.(active) || controls?.contains(active))
  ) {
    // Invariant: Loading parks focus on the title and hands it back after.
    if (!focusTargets.has(body)) focusTargets.set(body, active as HTMLElement);
    parent?.querySelector<HTMLElement>(".pane-title")?.focus();
  }
  element.inert = loading;
  if (controls) controls.inert = loading;
  const status = parent?.querySelector<HTMLElement>(".pane-loading-status");
  if (status) status.textContent = loading ? "Loading panel…" : "";
  const target = focusTargets.get(body);
  if (
    !loading &&
    target &&
    body.isConnected &&
    getComputedStyle(body as HTMLElement).visibility !== "hidden"
  ) {
    focusTargets.delete(body);
    // Invariant: Only take focus back from where loading left it, never from
    // a control the reader moved to meanwhile.
    if (
      target.isConnected &&
      !(target as HTMLButtonElement).disabled &&
      (!active ||
        active === document.body ||
        active === parent?.querySelector(".pane-title"))
    )
      target.focus({ preventScroll: true });
  }
}
