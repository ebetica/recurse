# Image previews

`zoom.ts` transforms the image frame and its comment marks together. Comment
boxes use normalized image coordinates, independent of zoom or translation.
The shared [box gesture](../comments/box/gesture.ts) measures the drag in screen
pixels, so tall or zoomed images do not require larger gestures.
When zoomed, dragging with one finger, a pen or a mouse pans. At fit, touch
swipes navigate the gallery; a mouse or pen drag does nothing. Touch and pen
hold, then drag to comment. Mouse comments use Command-drag on macOS and
Ctrl-drag elsewhere. Double-tap and double-click toggle zoom; pinch zooms and
pans. Browser wheel events cannot reliably distinguish a mouse from a trackpad,
so plain vertical scrolling zooms around the pointer in both directions. A
horizontal or Shift scroll pans a zoomed image, clamped to its edges.
Ctrl/Command-wheel keeps the faster response used by trackpad pinch.
At fit only, a predominantly horizontal scroll steps to the next/previous image
after 60 pixels. It steps once until wheel events pause for 250 ms, including
momentum across image and desktop file-tab changes. At a zoomed pan edge,
scrolling stays a pan and
never changes images. Line/page wheel deltas are normalized to pixels. These
controls are shared by every image in the image tab. At fit the image follows
a horizontal swipe, and a long vertical swipe closes the tab. A tap and the compact comment bar
explain commenting, updating for the pointer being used, including
pen input. Arrow keys pan when zoomed and Left/Right step at fit. Escape closes the tab;
the Fit image button, filled so it stays legible over any image, resets zoom. Download saves the original file with its
filename. On touch devices that support sharing files, it opens the system
share sheet so images can be saved to Photos; otherwise it downloads directly.
Long-press commenting is unchanged.

In chat and Markdown documents, [Open diagram](../mermaid.ts) fits the Mermaid
SVG in a full-screen viewer with the same zoom and pan gestures. The zoom bar
and arrow keys on the canvas also work without a pointer. Escape, Close diagram
or Back on phones returns to the diagram. In chat, Copy copies the Mermaid source from
above the diagram.

The image viewer starts with a compact bottom comment bar at every width. The fitted
image reserves space above that bar, measured once at opening or a width
change when collapsed. Zooming and panning may move the image
under that bar. The bar opens a bounded, independently scrolling comment list,
and expands into a bounded editor only for a draft; both overlay the image
without changing its fit. Text scrolls inside the
editor. The draft uses the conversation composer’s field and auto-growing sizing,
starting at one line and scrolling after five. Its Cancel and Comment are the
shared text buttons, spaced apart, with 44px touch targets on phones. The viewer shares the conversation
top bar and icon buttons, with 44px touch targets; single images have no pager.
The canvas height
is held from opening or a width change, so keyboard height changes cannot
re-fit it. `comments-layout.ts` follows the visual viewport to keep the controls
above the keyboard without resizing the canvas. Closing removes its viewport
listeners.

[The Files image viewer](../files/image-viewer.ts) owns the image tab and its
close path. The swipe/button/keyboard gallery walks every image in the
conversation in history order: uploads, published copies and live path
publications. Images opened from Explorer step through their folder's images
instead, so replies, Files and Explorer share this one viewer. A click or
double-click beside the image never closes it.

Markdown in replies, Files, Explorer and Artifacts uses a shared viewer rather
than a separate enlargement surface. [Image references](references.ts) choose
an original after a loaded figure is activated; linked figures keep their
link, and selections take precedence. Files and Explorer use double-click
for mouse input and retain tap and keyboard activation. Replies and Artifacts
keep their existing click or tap. Local image routes are operator-authenticated
and byte-validated. Published siblings take precedence; other relative paths use
the document’s source directory when known, and the working folder otherwise.
In Artifact Markdown, Command/Ctrl-drag or hold then drag
on a loaded local or inline image to comment on an area without opening the
viewer. The pending card keeps the original crop. On remount, the box returns
for images pinned to the same revision, but not for mutable local paths.
Sealed previews and web images are excluded.
Missing or non-image paths show “Image not found” with the reference.
Web images do not load automatically: “Show image from host” loads just that
image directly on click, without a referrer. This avoids a server-side fetch
proxy and keeps external network access an explicit operator decision. Small
raster data URLs render without a request. Other Markdown resource surfaces
remain stripped before insertion into the document.

The thread, the composer and the Files list (and images inside rendered
Markdown files) show `/thumbnail`: PNG, JPEG and WebP images from 128 KB to
25 MB arrive as WebP with the long side at most 1024 px
(`src/web/thumbnails.ts`); GIFs and animated PNGs arrive unchanged. The Files
detail view, the full-screen viewer, drawing and downloads load the original
bytes. A thumbnail that fails to load, as from a connected backend without the
route, retries once as the original.

The [drawing editor](editor.ts) loads [its stylesheet](style.css) together
with Excalidraw's on first use. A cancellable progress dialog stays visible
until the canvas code and stylesheet are ready.

The comment count includes other images in the gallery. Their entries open
the matching image for editing. Submit queues one message with all staged
comments and closes the image tab immediately. The conversation shows sending progress and keeps failed comments for retry. Command-Enter on macOS and Ctrl-Enter elsewhere submit comments, including from a comment field. Escape closes the floating comment editor first and keeps its comment; another Escape closes the viewer. Drawing Done also closes the dialog; drawing Cancel leaves it open.
