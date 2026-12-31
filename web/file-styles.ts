// Load the editor styles early in Explorer, or on first use elsewhere.
export function loadFileStyle(name: "code-editor") {
  const id = `${name}-style`;
  if (document.getElementById(id)) return;
  const link = document.createElement("link");
  link.id = id;
  link.rel = "stylesheet";
  link.href = `/static/${name}.css`;
  document.head.append(link);
}
