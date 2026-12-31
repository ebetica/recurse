// Reply links are serialized before display. Dispatch clicks and history separately so
// a plugin can open its links even when the page reuses a saved reply.
import {
  point,
  wrappers,
  type MessageLink,
} from "../src/shared/extension_points/index.js";

export function messageLink(
  link: MessageLink,
  normal: (link: MessageLink) => void,
) {
  point("message.link", normal)(link);
}

export function showLinks(root: DocumentFragment) {
  if (!wrappers("message.link").length) return;
  for (const anchor of root.querySelectorAll<HTMLAnchorElement>("a[href]"))
    messageLink(
      { action: "show", href: anchor.getAttribute("href")!, anchor },
      () => {},
    );
}

function modified(event: MouseEvent) {
  return (
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  );
}

export function followSection(
  anchor: HTMLAnchorElement,
  event: MouseEvent,
  scroll: () => void,
) {
  event.preventDefault();
  if (modified(event)) return scroll();
  messageLink(
    {
      action: "open",
      href: anchor.getAttribute("href")!,
      anchor,
      preventDefault: () => event.preventDefault(),
    },
    scroll,
  );
}

export function followLinks(ready: () => Promise<void> | undefined) {
  document.addEventListener("click", async (event) => {
    const link = (event.target as Element).closest<HTMLAnchorElement>(
      "a[href]",
    );
    if (!link || event.defaultPrevented || modified(event)) return;
    const href = link.getAttribute("href")!;
    const { fileOwner } = link.dataset;
    if (!fileOwner && !href.startsWith("#") && !link.closest(".msg.assistant"))
      return;
    const wait = fileOwner && ready();
    if (wait) {
      event.preventDefault();
      await wait;
    }
    messageLink(
      {
        action: "open",
        href,
        anchor: link,
        preventDefault: () => event.preventDefault(),
      },
      () => {
        if (wait) location.assign(href);
      },
    );
  });
}
