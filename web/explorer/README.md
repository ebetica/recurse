# Explorer

Explorer browses the selected agent’s working folder. On phones, a file opens in
place. On desktop, a file opens in a file tab. File paths in replies open through
the same viewer.

## Source files

- [browser.ts](browser.ts) owns the folder tree, search, and row navigation. Its
  `Browser` keeps the working root, loaded pages, search results and active row.
- [viewer.ts](viewer.ts) owns file previews, the editor, comments, and the close
  guard. Its `Viewer` keeps the selected path, preview and save state. The inline
  viewer reads the browser’s root; a tab uses the root from its key. Markdown
  uses the [document renderer](../document-markdown.ts) so relative images use
  the same checked path route as Files. PDFs, Office documents, audio and video reuse
  the [Files renderers](../files/preview.ts), reading the raw bytes. Image files
  open in the [image tab](../files/image-viewer.ts), the one image viewer,
  whose back/forward step through the images listed in the same folder, in
  listed order, and box comments keep their path key. Escape returns to the
  folder and focuses the last image viewed if its row is still listed. A missing image path still opens a tab that says so. Saved Explorer
  tabs that hold an existing image stay closed, because the tab probe reports
  image files unavailable.
- [tab.ts](tab.ts) owns the Explorer file-tab source, saved keys, and availability
  probes. Tabs have a `Viewer` but no `Browser`.
- [pane.ts](pane.ts) registers the pane and handles reply links. [index.ts](index.ts)
  is the public entry. [io.ts](io.ts) shares path and read helpers.

## Rules for changes

- Keep folder reads paged and the tree bounded. Cancel reads on leave; an aborted
  request must not replace newer results. Tabs validate the working root before
  extending a preview.
- Keep editor drafts in memory. Saves use the opened version unless the operator
  chooses Overwrite, and tell the agent the path, not the draft. Both the pane and
  tab use the viewer’s discard guard for editor changes. Staged comments stay
  in [conversation state](../comments.ts) even when a preview leaves the cache.
- Keep the viewer independent of the browser. The inline viewer gets its root,
  the visible file order and a repaint callback from the browser. Tab navigation
  can return focus to the browser without moving its tree state into the tab.
