// Keep interact.js and the rich editor out of read-only and presentation paths.
export const loadSlideViewer = () => import("./viewer.js");
export const loadSlideEditor = () => import("./editor.js");
