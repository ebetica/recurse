#!/usr/bin/env bun
// Existing repositories and remote environments run this path directly.
if (import.meta.main)
  await import(
    new URL(
      "../extensions/plugins/artifacts/publish_commit.ts",
      import.meta.url,
    ).href
  );
