---
name: slides
description: Author slide deck Artifacts.
---

# Slides

Use `artifact` to create only on request, or list to find the existing working path. Write `slides.json` at its root. Decks must not contain `index.md` or `index.html`: those win entry selection. Commit the JSON and any image files together. After each commit, open the slide pictures listed under `screenshots` with Read; fix the reported problems and any overlap, cut-off text or poor layout you see, and recommit until the report is clean. Link `[Title](#artifact=ID)`.

```json
{
  "format": "recurse-slides/1",
  "theme": "GitHub Light",
  "slides": [
    {
      "id": "intro",
      "layout": "title",
      "elements": [
        { "id": "headline", "type": "text", "text": "# Spring fieldwork" },
        { "id": "byline", "type": "text", "text": "Wetlands team", "style": { "color": "accent", "size": 38 } }
      ]
    },
    {
      "id": "sites",
      "layout": "title-body",
      "notes": "Describe the sampling protocol.",
      "elements": [
        { "id": "title", "type": "text", "text": "## Three habitats" },
        { "id": "list", "type": "text", "text": "- Marsh\n- Stream\n- Forest" },
        { "id": "dot", "type": "shape", "shape": "ellipse", "fill": "accent", "x": 1120, "y": 64, "w": 80, "h": 80 }
      ]
    }
  ]
}
```

- Theme: copy a name from `recurse_settings themes` (light and dark variants are separate). Missing themes display as GitHub Light. On request, import a palette with `add_theme` ([recurse-settings](../../../settings/skills/recurse-settings/SKILL.md)); Slides uses its colors, not custom CSS.
- Colors: `text`, `muted`, `accent`, `background`, `surface` or #hex.
- Canvas: 1280 × 720 pixels. Elements paint in order. Set `x`, `y` (top left), `w`, `h` (positive), optional `r` (−360 to 360 degrees about center). Keep content inside boxes; overflow clips.
- With `layout`, omit any coordinates to use slots by array position. `title` and `section`: heading then subtitle; `title-body`: heading then body; `two-column` and `image-right`: heading, left, right; `blank`: full canvas. Position extra elements explicitly.
- `text`: Markdown in `text` (inert; use separate images). Keep tables under 1,000 cells per element, including padded rows; split large tables. Use optional `style` with `size` (base px, default 32), `align` (left/center/right), `color`.
- `image`: commit e.g. `images/marsh.png` in this Artifact and use `"src": "images/marsh.png"`, `"fit": "cover"` or `"contain"` (default). No URLs or traversal.
- `shape`: `shape` is `rect`, `ellipse`, `line` or `arrow`; optional `fill` and `stroke` colors. Lines and arrows point right before rotation.
- Use stable nonempty string ids (≤128 bytes), unique per deck for slides and per slide for elements. Only documented fields. 1–200 slides, ≤100 elements each. Each text or optional slide `notes` ≤20 KiB; JSON ≤2 MiB. Notes are not displayed but are shared with the deck.
