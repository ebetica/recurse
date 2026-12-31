// pi-env's frame layout (its docs/protocol.md): u32 length | u8 type | u32 id
// | u32 jsonLength | json | payload. Both tunnel ends read and rewrite frames
// with these helpers; the frames themselves pass through unchanged.

export const REQUEST = 1;
export const RESULT = 2;
export const ERROR = 3;
export const EVENT = 4;
export const CANCEL = 5;
export const PING = 6;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function piEnvFrame(
  type: number,
  id: number,
  json: Record<string, unknown>,
  payload: Uint8Array = new Uint8Array(0),
): Uint8Array {
  const body = encoder.encode(JSON.stringify(json));
  const out = new Uint8Array(13 + body.length + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 9 + body.length + payload.length);
  view.setUint8(4, type);
  view.setUint32(5, id);
  view.setUint32(9, body.length);
  out.set(body, 13);
  out.set(payload, 13 + body.length);
  return out;
}

export interface PiEnvFrame {
  type: number;
  id: number;
  json: Record<string, unknown>;
  payload: Uint8Array;
}

/** Parse one whole pi-env frame (length prefix included). */
export function parsePiEnvFrame(bytes: Uint8Array): PiEnvFrame {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const jsonLength = view.getUint32(9);
  return {
    type: view.getUint8(4),
    id: view.getUint32(5),
    json: JSON.parse(decoder.decode(bytes.subarray(13, 13 + jsonLength))),
    payload: bytes.slice(13 + jsonLength),
  };
}

/** A copy of `bytes` with request id `id`. */
export function withId(bytes: Uint8Array, id: number): Uint8Array {
  const copy = bytes.slice();
  new DataView(copy.buffer).setUint32(5, id);
  return copy;
}
