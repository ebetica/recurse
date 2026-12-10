// How `serve` checks tunnel credentials. The environment token is kept as an
// scrypt digest; at most 30 wrong tokens a minute are checked across all
// addresses. Every refusal is held a second, but successful checks never wait
// behind refusals, so a paired server reconnects while someone guesses.
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const FAILED_ATTEMPT_MS = 1000;
const MAX_HELD = 256;
const TOKEN_FAILURES_PER_MINUTE = 30;
export const MIN_TOKEN_LENGTH = 24;

function derive(secret: string, salt: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) =>
    scrypt(secret, salt, 32, (error, key) =>
      error ? reject(error) : resolve(new Uint8Array(key)),
    ),
  );
}

/** `salt:hash` in hex, for storing a token without the token itself. */
export async function tokenDigest(token: string): Promise<string> {
  const salt = new Uint8Array(randomBytes(16));
  const hash = await derive(token, salt);
  return `${Buffer.from(salt).toString("hex")}:${Buffer.from(hash).toString("hex")}`;
}

export async function tokenMatches(
  token: string,
  stored: string,
): Promise<boolean> {
  const [salt, hash] = stored.trim().split(":");
  if (!salt || !hash) return false;
  const expected = new Uint8Array(Buffer.from(hash, "hex"));
  const actual = await derive(token, new Uint8Array(Buffer.from(salt, "hex")));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export class AttemptLimits {
  #tokenFailures: number[] = [];
  /** Refusals being held right now. */
  held = 0;
  #checking = 0;

  constructor(readonly now: () => number) {}

  /** Start a token check; false once checks in flight plus this minute's failures reach 30. */
  beginTokenCheck(): boolean {
    const since = this.now() - 60_000;
    this.#tokenFailures = this.#tokenFailures.filter((at) => at > since);
    if (
      this.#tokenFailures.length + this.#checking >=
      TOKEN_FAILURES_PER_MINUTE
    )
      return false;
    this.#checking++;
    return true;
  }

  endTokenCheck(failed: boolean): void {
    this.#checking--;
    if (failed) this.#tokenFailures.push(this.now());
  }

  /** Hold a refusal for a second; past 256 held refusals, answer 429 at once. */
  async refuse(response: Response): Promise<Response> {
    if (this.held >= MAX_HELD)
      return Response.json({ detail: "too many attempts" }, { status: 429 });
    this.held++;
    try {
      await Bun.sleep(FAILED_ATTEMPT_MS);
    } finally {
      this.held--;
    }
    return response;
  }
}
