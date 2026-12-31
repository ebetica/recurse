// v0.9.4 servers start remote hooks at this path.
await import(new URL("../../plugins/hooks/child.ts", import.meta.url).href);
