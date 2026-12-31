// The file response carries the first paint. Keep only picker colors in memory.
import {
  isSlidePalette,
  slideFallback,
  slideTheme,
  type SlideColors,
} from "../../protocol";
import type { PluginWeb } from "recurse/plugin";
export type ThemeSource = {
  backend: ReturnType<PluginWeb["remote"]>;
  guest: boolean;
};

function variables(colors: SlideColors) {
  return {
    "--slide-background": colors.background,
    "--slide-surface": colors.surface,
    "--slide-text": colors.text,
    "--slide-muted": colors.muted,
    "--slide-accent": colors.accent,
  };
}

type Choice = { name: string; colors: ReturnType<typeof variables> };
const cache = new WeakMap<ThemeSource["backend"]["call"], Choice[]>();

export function deckThemes(
  root: HTMLElement,
  signal: AbortSignal,
  { backend, guest }: ThemeSource,
) {
  let choices = cache.get(backend.call) ?? [];
  let current = "";
  let pending: Promise<typeof choices> | undefined;
  function paint(colors: ReturnType<typeof variables>) {
    for (const [key, value] of Object.entries(colors))
      root.style.setProperty(key, value);
    root.style.visibility = "";
  }
  function apply(name: string, initial?: SlideColors) {
    if (!initial && current === name) return;
    current = name;
    if (initial) return paint(variables(initial));
    if (choices.length) return update();
    if (guest) return;
    // An unsaved local draft can name a different palette than the file.
    root.style.visibility = "hidden";
    void refresh().catch(() => {
      root.style.visibility = "";
      if (!signal.aborted)
        console.warn("Could not load deck colors. Using app colors.");
    });
  }
  function update() {
    const choice =
      slideTheme(choices, current) ?? slideTheme(choices, slideFallback);
    if (choice) paint(choice.colors);
  }
  function refresh() {
    return (pending ??= load().finally(() => {
      pending = undefined;
    }));
  }
  async function load() {
    const response = await backend.call(
      "GET /api/settings/slide-themes",
      { init: { signal, cache: "no-store" } },
      { timeoutMs: 8000 },
    );
    if (!response.ok) throw Error("Could not load themes");
    const themes = await response.json();
    if (
      !themes.some((t) => t.name === slideFallback) ||
      themes.some(
        (t) => typeof t.name !== "string" || !isSlidePalette(t.slideColors),
      )
    )
      throw Error("Invalid slide palettes");
    if (!signal.aborted) {
      choices = themes.map(({ name, slideColors }) => ({
        name,
        colors: variables(slideColors),
      }));
      cache.set(backend.call, choices);
      update();
    }
    return choices;
  }
  return {
    apply,
    refresh,
    get choices() {
      return choices;
    },
  };
}
