// Files, Changes and source viewers share one stylesheet even with a custom page entry.
const link = document.createElement("link");
link.rel = "stylesheet";
link.href = "/static/previews.css";
document.head.append(link);
