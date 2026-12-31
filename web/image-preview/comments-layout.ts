/** Reserve the compact bar, freeze canvases, and follow the keyboard. */
export function installImageCommentLayout(body: HTMLElement): () => void {
  const controller = new AbortController();
  const options = { signal: controller.signal };
  let width = 0;
  let height = 0;
  const measureCompactBar = () => {
    const sidebar = body.querySelector(".image-comment-sidebar");
    if (
      sidebar?.classList.contains("comments-open") ||
      sidebar?.querySelector(
        ".report-comment-popover:not([hidden]), .comment-bar-thread",
      )
    )
      return;
    const bar = sidebar?.querySelector<HTMLElement>(".report-sendbar");
    if (!bar?.offsetHeight) return;
    body.style.setProperty(
      "--image-comment-bar-height",
      `${bar.offsetHeight}px`,
    );
    observer.disconnect();
  };
  const observer = new MutationObserver(measureCompactBar);
  // A pane body starts below the app bar, so the canvas is measured from its
  // top once it is laid out; a dialog body starts at zero.
  let top = 0;
  let measured = false;
  const update = () => {
    if (width !== innerWidth || (!measured && body.offsetHeight)) {
      width = innerWidth;
      measured = !!body.offsetHeight;
      top = Math.max(0, body.getBoundingClientRect().top);
      height = innerHeight;
      observer.observe(body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["class", "hidden"],
      });
      measureCompactBar();
    }
    const viewport = visualViewport;
    const zoomed = viewport && viewport.scale > 1;
    body.style.setProperty(
      "--image-overlay-left",
      zoomed ? `${viewport.offsetLeft}px` : "0px",
    );
    body.style.setProperty(
      "--image-overlay-right",
      zoomed ? `${innerWidth - viewport.offsetLeft - viewport.width}px` : "0px",
    );
    const bottom = viewport
      ? viewport.offsetTop + viewport.height
      : innerHeight;
    body.style.setProperty("--image-canvas-height", `${height - top}px`);
    body.style.setProperty("--image-overlay-lift", `${height - bottom}px`);
    body.style.setProperty(
      "--image-visible-height",
      `${(viewport?.height ?? innerHeight) - top}px`,
    );
  };
  window.addEventListener("resize", update, options);
  visualViewport?.addEventListener("resize", update, options);
  visualViewport?.addEventListener("scroll", update, options);
  update();
  // A pane body is laid out after it mounts; measure it once it has a size.
  const sized = new ResizeObserver(() => {
    if (measured) return sized.disconnect();
    update();
  });
  sized.observe(body, { box: "border-box" });
  return () => {
    sized.disconnect();
    controller.abort();
    observer.disconnect();
  };
}
