// What `./recurse serve` keeps under its data folder:
// the token's scrypt digest, its TLS certificate, and per server a SHA-256
// secret digest, last contact, command records and the agents' folders. The
// token and secrets themselves are never written.
import {
  createHash,
  randomBytes,
  timingSafeEqual,
  X509Certificate,
} from "node:crypto";
import { spawn } from "node:child_process";
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tokenDigest } from "./credentials";

export const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;
const TOKEN_PREFIX = "rmt_";

export function digest(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

/** Constant-time comparison of a secret with a stored digest. */
export function matches(secret: string, stored: string): boolean {
  const a = new Uint8Array(Buffer.from(digest(secret), "hex"));
  const b = new Uint8Array(Buffer.from(stored.trim(), "hex"));
  return a.length === b.length && timingSafeEqual(a, b);
}

function newToken(): string {
  return TOKEN_PREFIX + randomBytes(32).toString("base64url");
}

/** Write `text` atomically with mode 0600. */
export async function writePrivate(path: string, text: string): Promise<void> {
  const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temporary, text, { mode: 0o600 });
  await rename(temporary, path);
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export class EnvironmentStore {
  constructor(readonly root: string) {}

  get trash(): string {
    return join(this.root, ".trash");
  }

  serverDir(server: string): string {
    return join(this.root, "servers", server);
  }

  agentDir(server: string, agent: string): string {
    return join(this.serverDir(server), "agents", agent);
  }

  async init(): Promise<void> {
    await mkdir(join(this.root, "servers"), { recursive: true, mode: 0o700 });
    await mkdir(this.trash, { recursive: true, mode: 0o700 });
  }

  /** The stored token digest, or null before the first token. */
  async tokenDigest(): Promise<string | null> {
    return await readText(join(this.root, "token.scrypt"));
  }

  /** Create and store a new token; return it so it can be shown once. */
  async replaceToken(): Promise<string> {
    const token = newToken();
    await writePrivate(
      join(this.root, "token.scrypt"),
      `${await tokenDigest(token)}\n`,
    );
    return token;
  }

  async tokenSpent(token: string): Promise<boolean> {
    return (
      (await readText(join(this.root, "token-spent.sha256")))?.trim() ===
      digest(token)
    );
  }

  async spendToken(token: string): Promise<void> {
    await writePrivate(
      join(this.root, "token-spent.sha256"),
      `${digest(token)}\n`,
    );
  }

  /** The recorded secret digest of a paired server, or null. */
  async serverSecret(server: string): Promise<string | null> {
    return await readText(join(this.serverDir(server), "secret.sha256"));
  }

  /** Pair a server: record its secret's digest (trust on first use). */
  async recordServerSecret(server: string, secret: string): Promise<void> {
    const dir = this.serverDir(server);
    await mkdir(join(dir, "agents"), { recursive: true, mode: 0o700 });
    await writePrivate(join(dir, "secret.sha256"), `${digest(secret)}\n`);
  }

  /** Record a connect or disconnect; a forgotten server has no folder left. */
  async recordContact(server: string, at: number): Promise<void> {
    await writePrivate(
      join(this.serverDir(server), "contact.json"),
      JSON.stringify({ at }),
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT")
        console.warn("[serve] could not record tunnel contact");
    });
  }

  async writeCommands(server: string, commands: unknown[]): Promise<void> {
    await writePrivate(
      join(this.serverDir(server), "commands.json"),
      `${JSON.stringify(commands, null, 1)}\n`,
    );
  }

  /** Servers known here, with their last contact (epoch ms, or null). */
  async servers(): Promise<{ id: string; lastContact: number | null }[]> {
    let names: string[];
    try {
      names = await readdir(join(this.root, "servers"));
    } catch {
      return [];
    }
    const out = [];
    for (const id of names.filter((name) => ID_PATTERN.test(name)).sort()) {
      const contact = await readText(join(this.serverDir(id), "contact.json"));
      const at =
        contact === null ? null : (JSON.parse(contact) as { at?: unknown }).at;
      out.push({ id, lastContact: typeof at === "number" ? at : null });
    }
    return out;
  }

  /**
   * The certificate and key `serve` presents, created self-signed on first
   * use with `openssl`. Returns the PEMs and the SHA-256 fingerprint.
   */
  async certificate(): Promise<{
    cert: string;
    key: string;
    fingerprint: string;
  }> {
    const dir = join(this.root, "tls");
    const certPath = join(dir, "cert.pem");
    const keyPath = join(dir, "key.pem");
    if ((await readText(certPath)) === null) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await new Promise<void>((resolve, reject) => {
        const child = spawn(
          "openssl",
          [
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-nodes",
            "-keyout",
            `${keyPath}.new`,
            "-out",
            `${certPath}.new`,
            "-days",
            "3650",
            "-subj",
            "/CN=recurse-machine",
          ],
          { stdio: ["ignore", "ignore", "pipe"] },
        );
        let stderr = "";
        child.stderr.on(
          "data",
          (chunk) => (stderr = (stderr + String(chunk)).slice(-256)),
        );
        child.once("error", (error) =>
          reject(new Error(`openssl: ${error.message}`)),
        );
        child.once("close", (code) =>
          code === 0
            ? resolve()
            : reject(new Error(`openssl failed: ${stderr.trim()}`)),
        );
      });
      await chmod(`${keyPath}.new`, 0o600);
      await chmod(`${certPath}.new`, 0o600);
      await rename(`${keyPath}.new`, keyPath);
      await rename(`${certPath}.new`, certPath);
    }
    return await this.loadCertificate(certPath, keyPath);
  }

  async loadCertificate(certPath: string, keyPath: string) {
    const cert = await readFile(certPath, "utf8");
    const key = await readFile(keyPath, "utf8");
    const fingerprint = new X509Certificate(cert).fingerprint256.replaceAll(
      ":",
      "",
    );
    return { cert, key, fingerprint };
  }

  /** Bytes under a server's folder, counted with `du -sk`. */
  async size(server: string): Promise<number | null> {
    try {
      await stat(this.serverDir(server));
    } catch {
      return null;
    }
    return await new Promise((resolve) => {
      const child = spawn("du", ["-sk", this.serverDir(server)], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      let out = "";
      child.stdout.on("data", (chunk) => (out += String(chunk)));
      child.once("error", () => resolve(null));
      child.once("close", () => {
        const kib = Number.parseInt(out, 10);
        resolve(Number.isFinite(kib) ? kib * 1024 : null);
      });
    });
  }
}
