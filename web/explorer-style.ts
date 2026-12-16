// Explorer and standalone Doc Source share the CodeMirror styles.
export function loadExplorerStyle() {
  if (!document.getElementById("explorer-style")) {
    const link = document.createElement("link");
    link.id = "explorer-style";
    link.rel = "stylesheet";
    link.href = "/static/explorer.css";
    document.head.append(link);
  }
}
