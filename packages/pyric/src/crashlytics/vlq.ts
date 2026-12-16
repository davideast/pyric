/**
 * Pure Base64-VLQ decoder and encoder used by source-map stack symbolication.
 * Zero external dependencies and safe across browser, worker, Bun, and Node.
 */

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const VLQ_BASE_SHIFT = 5;
const VLQ_BASE = 1 << VLQ_BASE_SHIFT;
const VLQ_BASE_MASK = VLQ_BASE - 1;
const VLQ_CONTINUATION_BIT = VLQ_BASE;
const MAX_VLQ_SHIFT = 30;

const BASE64_DECODE_TABLE = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE64_CHARS.length; i += 1) {
  BASE64_DECODE_TABLE[BASE64_CHARS.charCodeAt(i)] = i;
}

function decodeBase64Char(charCode: number): number {
  if (charCode < 0 || charCode >= BASE64_DECODE_TABLE.length) {
    return -1;
  }
  return BASE64_DECODE_TABLE[charCode]!;
}

/** Decodes one Base64-VLQ integer starting at `startIndex`, returning `null` on malformed input. */
export function decodeVlq(
  encoded: string,
  startIndex = 0,
): { readonly value: number; readonly nextIndex: number } | null {
  let index = startIndex;
  let result = 0;
  let shift = 0;
  let continuation = false;

  do {
    if (index >= encoded.length || shift > MAX_VLQ_SHIFT) {
      return null;
    }
    const digit = decodeBase64Char(encoded.charCodeAt(index));
    index += 1;
    if (digit === -1) {
      return null;
    }
    continuation = (digit & VLQ_CONTINUATION_BIT) !== 0;
    result += (digit & VLQ_BASE_MASK) << shift;
    shift += VLQ_BASE_SHIFT;
  } while (continuation);

  const isNegative = (result & 1) === 1;
  const magnitude = result >>> 1;
  const value = magnitude === 0 ? 0 : isNegative ? -magnitude : magnitude;
  return { value, nextIndex: index };
}

/** Decodes every Base64-VLQ integer in a single mapping segment, returning `null` if malformed. */
export function decodeVlqSegment(segment: string): number[] | null {
  if (segment.length === 0) {
    return [];
  }
  const values: number[] = [];
  let index = 0;
  while (index < segment.length) {
    const decoded = decodeVlq(segment, index);
    if (decoded === null) {
      return null;
    }
    values.push(decoded.value);
    index = decoded.nextIndex;
  }
  return values;
}

/** Encodes a signed integer into Base64-VLQ format. */
export function encodeVlq(value: number): string {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Cannot VLQ-encode non-finite number: ${value}`);
  }
  const truncated = Math.trunc(value);
  let vlq = truncated < 0 ? ((-truncated) << 1) + 1 : truncated << 1;
  let out = '';
  do {
    let digit = vlq & VLQ_BASE_MASK;
    vlq >>>= VLQ_BASE_SHIFT;
    if (vlq > 0) {
      digit |= VLQ_CONTINUATION_BIT;
    }
    out += BASE64_CHARS[digit]!;
  } while (vlq > 0);
  return out;
}

/** Encodes a sequence of signed integers as a single Base64-VLQ segment. */
export function encodeVlqSegment(values: readonly number[]): string {
  let out = '';
  for (const value of values) {
    out += encodeVlq(value);
  }
  return out;
}
