// Icons for the slide editor and its filmstrip.
const outline = (body: string): string =>
  `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const slideIcon = (path: string) => outline(`<path d="${path}"/>`);
export const SLIDE_ICONS = {
  theme: outline(
    '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
  ),
  shape: outline(
    '<rect x="3" y="3" width="11" height="11" rx="2"/><circle cx="15" cy="15" r="6"/>',
  ),
};
export const MORE_ICON =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>';
export const MESSAGE_ICON = `<svg class="message-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16v12H8l-4 3V5z"/><path d="M8 9h8M8 13h5"/></svg>`;
export const COPY_ICON = `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
export const FORMAT_ICONS: Record<string, string> = {
  strong: outline('<path d="M7 4h6a4 4 0 0 1 0 8H7zm0 8h7a4 4 0 0 1 0 8H7z"/>'),
  em: outline('<path d="M10 4h9M5 20h9M14 4l-4 16"/>'),
  underline: outline('<path d="M7 4v7a5 5 0 0 0 10 0V4M5 20h14"/>'),
  link: outline(
    '<path d="M10 13a5 5 0 0 0 7-7l-2-2M14 11a5 5 0 0 0-7 7l2 2"/>',
  ),
  bullet_list: outline(
    '<path d="M9 5h12M9 12h12M9 19h12M3 5h1M3 12h1M3 19h1"/>',
  ),
};
