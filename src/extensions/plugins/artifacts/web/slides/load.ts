// Keep interact.js and the rich editor out of read-only and presentation paths.
import { loadMarkdown } from "recurse/document-view";
export const loadSlideViewer = () => import("./viewer.js");
export async function loadSlideEditor() {
  const [{ editSlides }, { mountEditor }] = await Promise.all([
    import("./editor.js"),
    loadMarkdown(),
  ]);
  return { editSlides: editSlides.bind(null, mountEditor) };
}
