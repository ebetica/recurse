import { expect } from "bun:test";
import type { Page, Route } from "playwright";

export async function holdRoutes(
  page: Page,
  matcher: Parameters<Page["route"]>[0],
) {
  const held: Route[] = [];
  let arrived = () => {};
  await page.route(matcher, (route) => {
    held.push(route);
    arrived();
  });
  return {
    async next(method?: string, url?: string): Promise<Route> {
      while (!held.length)
        await new Promise<void>((resolve) => (arrived = resolve));
      const route = held.shift()!;
      if (method) expect(route.request().method()).toBe(method);
      if (url) expect(route.request().url()).toBe(url);
      return route;
    },
    pending: () => held.length,
  };
}
