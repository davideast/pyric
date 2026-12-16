/**
 * Isomorphic WebCrypto RFC 4226 / RFC 6238 HMAC-SHA1 TOTP primitives.
 *
 * Uses only standard `crypto.subtle` and `crypto.getRandomValues` so the core
 * `pyric/auth` bundle stays free of Node-only crypto dependencies.
 */

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const DEFAULT_PERIOD_SEC = 30;
const DEFAULT_DIGITS = 6;
const DEFAULT_SKEW_STEPS = 1;

/** Generate a random RFC 4648 Base32 secret (no padding). */
export function generateBase32Secret(byteLength = 20): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 0x1f];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f];
  }
  return output;
}

/** Decode an RFC 4648 Base32 string into raw secret bytes. */
function decodeBase32(secret: string): Uint8Array {
  const normalized = secret.replace(/[\s-]+/g, '').replace(/=+$/, '').toUpperCase();
  if (normalized.length === 0) {
    throw new Error('TOTP secret must not be empty.');
  }
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (let i = 0; i < normalized.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(normalized[i]!);
    if (idx === -1) {
      throw new Error(`Invalid Base32 character in TOTP secret at index ${i}.`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(bytes);
}

/** Compute an RFC 4226 HOTP code for an integer time-step counter using WebCrypto HMAC-SHA1. */
async function computeHotp(
  secretBytes: Uint8Array,
  counter: bigint,
  digits = DEFAULT_DIGITS,
): Promise<string> {
  const counterBuffer = new ArrayBuffer(8);
  new DataView(counterBuffer).setBigUint64(0, counter, false);
  const keyBytes = new Uint8Array(secretBytes.byteLength);
  keyBytes.set(secretBytes);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  );
  const macBuffer = await crypto.subtle.sign('HMAC', cryptoKey, counterBuffer);
  const mac = new Uint8Array(macBuffer);
  const offset = mac[mac.length - 1]! & 0x0f;
  const binary =
    ((mac[offset]! & 0x7f) << 24) |
    ((mac[offset + 1]! & 0xff) << 16) |
    ((mac[offset + 2]! & 0xff) << 8) |
    (mac[offset + 3]! & 0xff);
  const modulo = 10 ** digits;
  return String(binary % modulo).padStart(digits, '0');
}

/** Compute the RFC 6238 TOTP code for `secretKey` at `timestampMs`. */
export async function generateTotpCode(
  secretKey: string,
  timestampMs: number,
  periodSec = DEFAULT_PERIOD_SEC,
  digits = DEFAULT_DIGITS,
): Promise<string> {
  const secretBytes = decodeBase32(secretKey);
  const counter = BigInt(Math.floor(timestampMs / 1000 / periodSec));
  return computeHotp(secretBytes, counter, digits);
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Verify a user-supplied TOTP code against `secretKey` at `timestampMs`
 * within `+/- skewSteps` time windows (default 1 step = +/- 30s).
 */
export async function verifyTotpCode(
  secretKey: string,
  code: string,
  timestampMs: number,
  options?: {
    periodSec?: number;
    digits?: number;
    skewSteps?: number;
  },
): Promise<boolean> {
  const periodSec = options?.periodSec ?? DEFAULT_PERIOD_SEC;
  const digits = options?.digits ?? DEFAULT_DIGITS;
  const skewSteps = options?.skewSteps ?? DEFAULT_SKEW_STEPS;
  if (typeof code !== 'string' || code.length !== digits || !/^\d+$/.test(code)) {
    return false;
  }
  const secretBytes = decodeBase32(secretKey);
  const baseStep = BigInt(Math.floor(timestampMs / 1000 / periodSec));
  let matched = false;
  for (let delta = -skewSteps; delta <= skewSteps; delta += 1) {
    const candidateStep = baseStep + BigInt(delta);
    if (candidateStep < 0n) continue;
    const expected = await computeHotp(secretBytes, candidateStep, digits);
    if (constantTimeEqual(expected, code)) {
      matched = true;
    }
  }
  return matched;
}
