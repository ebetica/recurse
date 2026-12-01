import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const TARGETS = [
  "linux-x64",
  "linux-aarch64",
  "linux-x64-musl",
  "linux-aarch64-musl",
  "darwin-x64",
  "darwin-aarch64",
];

function storedZip(name: string, data: Uint8Array): Uint8Array {
  const path = new TextEncoder().encode(name);
  const crc = Bun.hash.crc32(data);
  const local = new DataView(new ArrayBuffer(30));
  const central = new DataView(new ArrayBuffer(46));
  const end = new DataView(new ArrayBuffer(22));
  local.setUint32(0, 0x04034b50, true);
  local.setUint16(4, 20, true);
  local.setUint16(12, 0x21, true);
  local.setUint32(14, crc, true);
  local.setUint32(18, data.length, true);
  local.setUint32(22, data.length, true);
  local.setUint16(26, path.length, true);
  central.setUint32(0, 0x02014b50, true);
  central.setUint16(4, (3 << 8) | 20, true);
  central.setUint16(6, 20, true);
  central.setUint16(14, 0x21, true);
  central.setUint32(16, crc, true);
  central.setUint32(20, data.length, true);
  central.setUint32(24, data.length, true);
  central.setUint16(28, path.length, true);
  central.setUint32(38, (0o100755 << 16) >>> 0, true);
  const centralOffset = 30 + path.length + data.length;
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, 1, true);
  end.setUint16(10, 1, true);
  end.setUint32(12, 46 + path.length, true);
  end.setUint32(16, centralOffset, true);
  return new Uint8Array(
    Buffer.concat([
      new Uint8Array(local.buffer),
      path,
      data,
      new Uint8Array(central.buffer),
      path,
      new Uint8Array(end.buffer),
    ]),
  );
}

interface BunReleaseFixture {
  readonly url: string;
  readonly downloads: string[];
  pin(checkout: string, version?: string, checksum?: string): void;
  stop(): void;
}

export function serveBunReleases(): BunReleaseFixture {
  const zips = new Map<string, Uint8Array>();
  const zip = (version: string, target: string): Uint8Array => {
    const key = `${version}/${target}`;
    if (!zips.has(key)) {
      const script =
        `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit 0; fi\n` +
        `export BUN_FIXTURE_VERSION=${version}\nexec '${process.execPath}' "$@"\n`;
      zips.set(
        key,
        storedZip(`bun-${target}/bun`, new TextEncoder().encode(script)),
      );
    }
    return zips.get(key)!;
  };
  const downloads: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const path = new URL(request.url).pathname;
      const match = path.match(
        /^\/bun-v(\d+\.\d+\.\d+)\/bun-([a-z0-9-]+)\.zip$/,
      );
      if (!match || !TARGETS.includes(match[2]!))
        return new Response("not found", { status: 404 });
      downloads.push(path);
      return new Response(zip(match[1]!, match[2]!));
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    downloads,
    pin(checkout, version = Bun.version, checksum) {
      writeFileSync(join(checkout, ".bun-version"), `${version}\n`);
      writeFileSync(
        join(checkout, "scripts/bun.sha256"),
        TARGETS.map(
          (target) =>
            `${checksum ?? createHash("sha256").update(zip(version, target)).digest("hex")}  bun-${target}.zip\n`,
        ).join(""),
      );
    },
    stop: () => server.stop(true),
  };
}
