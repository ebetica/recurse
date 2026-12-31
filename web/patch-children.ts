// Live Markdown and syntax colours reuse unchanged nodes and text prefixes.
export function patch(parent: ParentNode, next: ParentNode) {
  let old = parent.firstChild;
  for (const node of Array.from(next.childNodes)) {
    if (!old) {
      parent.append(node);
      continue;
    }
    const following = old.nextSibling;
    if (!old.isEqualNode(node)) {
      if (old instanceof Text && node instanceof Text) {
        // Code gains a trailing newline even when the last line is incomplete.
        const a = old.data;
        const b = node.data;
        let from = 0;
        while (from < a.length && a[from] === b[from]) from++;
        old.replaceData(from, a.length - from, b.slice(from));
      } else if (old instanceof Element && node instanceof Element) {
        const code =
          old.matches("code.source-syntax") &&
          node.matches("code") &&
          old.className === node.className + " source-syntax";
        const held = code ? old.textContent! : "";
        if (
          held.endsWith("\n") &&
          node.textContent!.startsWith(held.slice(0, -1))
        ) {
          // Keep the coloured prefix until the worker returns the new spans.
          const last = document
            .createTreeWalker(old, NodeFilter.SHOW_TEXT)
            .lastChild() as Text;
          last.deleteData(last.length - 1, 1);
          old.append(node.textContent!.slice(held.length - 1));
        } else if (old.cloneNode(false).isEqualNode(node.cloneNode(false)))
          patch(old, node);
        else old.replaceWith(node);
      } else old.replaceWith(node);
    }
    old = following;
  }
  while (old) {
    const following = old.nextSibling;
    old.remove();
    old = following;
  }
}
