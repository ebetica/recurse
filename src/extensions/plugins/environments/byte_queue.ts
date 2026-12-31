// Received bytes waiting to be parsed, kept as a list of chunks so large
// messages arriving in many pieces are copied once, not on every chunk.
export class ByteQueue {
  #chunks: Uint8Array[] = [];
  length = 0;

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    // A plain view, so `slice` copies even when a Node Buffer arrives.
    this.#chunks.push(
      new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
    );
    this.length += chunk.length;
  }

  /** The first `count` bytes as one array, without consuming them. */
  peek(count: number): Uint8Array {
    const first = this.#chunks[0];
    if (first !== undefined && first.length >= count)
      return first.subarray(0, count);
    const out = new Uint8Array(Math.min(count, this.length));
    let at = 0;
    for (const chunk of this.#chunks) {
      if (at >= out.length) break;
      const part = chunk.subarray(0, out.length - at);
      out.set(part, at);
      at += part.length;
    }
    if (out.length === this.length) this.#chunks = [out];
    return out;
  }

  /** Remove and return the first `count` bytes. */
  take(count: number): Uint8Array {
    const out = this.peek(count).slice();
    let left = count;
    while (left > 0) {
      const first = this.#chunks[0]!;
      if (first.length <= left) {
        this.#chunks.shift();
        left -= first.length;
      } else {
        this.#chunks[0] = first.subarray(left);
        left = 0;
      }
    }
    this.length -= count;
    return out;
  }
}
