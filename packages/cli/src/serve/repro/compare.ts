/**
 * Compare a replayed frame with the recorded one.
 *
 * Two runs of the same operations differ in values nobody chose: generated ids
 * (anonymous uids, push keys, document ids, download tokens) and times. The
 * comparison treats them as follows.
 *
 * - Generated ids are bound: the first time a recorded id and a replayed id sit
 *   at the same place, the replay records that the replayed id stands for the
 *   recorded one, rewrites later frames it sends with the replayed id, and maps
 *   replayed values back before comparing. A recorded id bound to two replayed
 *   ids is a divergence.
 * - Times compare equal to times: epoch milliseconds, `{ seconds, nanoseconds }`
 *   timestamps, ISO and HTTP dates, and the `iat`, `exp` and `auth_time` claims.
 *   A JWT is compared by its decoded header and claims so a signature tag over
 *   freshly minted timestamps never causes a false divergence. A recording made
 *   before ID tokens were JWTs holds `sandbox-id-token-<uid>-<serial>:` and its
 *   claims as JSON, and still compares by those claims.
 *
 * Everything else must be equal.
 */
import { defineOwnField, isPlainObject, jwtParts } from './format.js';

const ID_CHARS = /^[A-Za-z0-9_-]+$/;
const TOKEN_SPLIT = /([^A-Za-z0-9_-]+)/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const TIME_CLAIMS = new Set(['iat', 'exp', 'auth_time']);
/** An ID token in the shape before JWTs: `sandbox-id-token-<uid>-<serial>:` and its claims as JSON. */
const SANDBOX_ID_TOKEN = /^(sandbox-id-token-[^:]*):(\{.*\})$/s;
/** Synthetic per-engine AI response ids (`sbx-1`, `sbx-2`, ...) that restart after a window rollover. */
const SYNTH_AI_RESPONSE_ID = /^sbx-\d+$/;
/** Per-host Messaging client ids (`port-client-1`, ...) that restart after a window rollover. */
const MESSAGING_PORT_CLIENT_ID = /^port-client-\d+$/;
export const TIME = '<time>';

/** Expand JWT strings into their header and claims so id binding and normalization inspect their contents. */
function expandComparable(value: unknown): unknown {
  if (typeof value === 'string') {
    const jwt = jwtParts(value);
    if (jwt !== null) {
      return { jwt: { header: expandComparable(jwt.header), claims: expandComparable(jwt.claims) } };
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(expandComparable);
  if (!isPlainObject(value)) return value;
  const copy: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    defineOwnField(copy, key, expandComparable(child));
  }
  return copy;
}

/** True for a string shaped like a generated id: long, id characters, not a plain word. */
export function isGeneratedId(value: string): boolean {
  const isLong = value.length >= 16;
  const hasDigit = /\d/.test(value);
  const hasMixedCase = /[a-z]/.test(value) && /[A-Z]/.test(value);
  return isLong && ID_CHARS.test(value) && (hasDigit || hasMixedCase);
}

function isEpochMillis(value: number): boolean {
  return Number.isInteger(value) && value >= 1e12 && value < 1e14;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isTimestampObject(value: Record<string, unknown>, keys: string[]): boolean {
  if (!Object.hasOwn(value, 'seconds') || !isFiniteNumber(value.seconds)) return false;
  const hasNanoseconds = Object.hasOwn(value, 'nanoseconds') && isFiniteNumber(value.nanoseconds);
  const hasNanos = Object.hasOwn(value, 'nanos') && isFiniteNumber(value.nanos);
  if (hasNanoseconds === hasNanos) return false;
  if (keys.length === 2) return true;
  if (keys.length !== 3) return false;
  if (Object.hasOwn(value, 'type') && value.type === 'firestore/timestamp/1.0') {
    return hasNanoseconds;
  }
  if (Object.hasOwn(value, '__type') && value.__type === 'timestamp') {
    return true;
  }
  return false;
}

/** Times become {@link TIME}; JSON text and JWTs inside strings are compared by the values they encode. */
export function normalize(value: unknown): unknown {
  if (typeof value === 'number') return isEpochMillis(value) ? TIME : value;
  if (typeof value === 'string') {
    const isTime = ISO_DATE.test(value) || HTTP_DATE.test(value) || (/^\d{13}$/.test(value));
    if (isTime) return TIME;
    const jwt = jwtParts(value);
    if (jwt !== null) {
      return { jwt: { header: normalize(jwt.header), claims: normalize(jwt.claims) } };
    }
    const sandboxIdToken = SANDBOX_ID_TOKEN.exec(value);
    if (sandboxIdToken !== null) {
      const claims = normalize(sandboxIdToken[2]);
      return { sandboxIdToken: sandboxIdToken[1], claims };
    }
    const mayBeJson = value.startsWith('{') || value.startsWith('[');
    if (mayBeJson) {
      try {
        return { json: normalize(JSON.parse(value)) };
      } catch {
        return value;
      }
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (!isPlainObject(value)) return value;
  const keys = Object.keys(value);
  if (isTimestampObject(value, keys)) return TIME;
  const copy: Record<string, unknown> = {};
  for (const key of keys.sort()) {
    const child = value[key];
    let normalizedChild: unknown;
    if (TIME_CLAIMS.has(key) && typeof child === 'number') {
      normalizedChild = TIME;
    } else {
      normalizedChild = normalize(child);
    }
    defineOwnField(copy, key, normalizedChild);
  }
  return copy;
}

/** Recorded ids and the replayed ids that stand for them, one plane at a time. */
export class IdBindings {
  private readonly forward = new Map<string, string>();
  private readonly backward = new Map<string, string>();

  /** Bind a recorded id to a replayed one. False when either side is already bound elsewhere. */
  bind(recorded: string, replayed: string): boolean {
    const known = this.forward.get(recorded);
    if (known !== undefined) return known === replayed;
    const claimed = this.backward.get(replayed);
    if (claimed !== undefined) return claimed === recorded;
    this.forward.set(recorded, replayed);
    this.backward.set(replayed, recorded);
    return true;
  }

  /** A recorded frame as the replay sends it: recorded ids become replayed ids. */
  toReplay(value: unknown): unknown {
    return rewrite(value, this.forward);
  }

  /** A replayed frame in the recording's ids. */
  toRecorded(value: unknown): unknown {
    return rewrite(value, this.backward);
  }
}

function rewriteString(value: string, map: Map<string, string>): string {
  if (map.size === 0) return value;
  const whole = map.get(value);
  if (whole !== undefined) return whole;
  return value.split(TOKEN_SPLIT).map((part) => map.get(part) ?? part).join('');
}

function rewrite(value: unknown, map: Map<string, string>): unknown {
  if (map.size === 0) return value;
  if (typeof value === 'string') return rewriteString(value, map);
  if (Array.isArray(value)) return value.map((child) => rewrite(child, map));
  if (!isPlainObject(value)) return value;
  const copy: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) defineOwnField(copy, rewriteString(key, map), rewrite(child, map));
  return copy;
}

function isBindableGeneratedToken(left: string, right: string): boolean {
  if (isGeneratedId(left) && isGeneratedId(right) && left.length === right.length) {
    return true;
  }
  if (SYNTH_AI_RESPONSE_ID.test(left) && SYNTH_AI_RESPONSE_ID.test(right)) {
    return true;
  }
  return MESSAGING_PORT_CLIENT_ID.test(left) && MESSAGING_PORT_CLIENT_ID.test(right);
}

/**
 * Learn bindings from a recorded and a replayed value with the same shape:
 * strings at the same place, string tokens at the same place, and object keys
 * present on one side only, paired when exactly one is unmatched on each side.
 */
export function learnBindings(recorded: unknown, replayed: unknown, bindings: IdBindings): void {
  if (typeof recorded === 'string' && typeof replayed === 'string') {
    if (recorded === replayed) return;
    const left = recorded.split(TOKEN_SPLIT);
    const right = replayed.split(TOKEN_SPLIT);
    if (left.length !== right.length) return;
    for (let index = 0; index < left.length; index++) {
      const differs = left[index] !== right[index];
      const bothIds = differs && isBindableGeneratedToken(left[index], right[index]);
      if (bothIds) bindings.bind(left[index], right[index]);
    }
    return;
  }
  if (Array.isArray(recorded) && Array.isArray(replayed)) {
    const count = Math.min(recorded.length, replayed.length);
    for (let index = 0; index < count; index++) learnBindings(recorded[index], replayed[index], bindings);
    return;
  }
  if (!isPlainObject(recorded) || !isPlainObject(replayed)) return;
  const onlyRecorded = Object.keys(recorded).filter((key) => !(key in replayed));
  const onlyReplayed = Object.keys(replayed).filter((key) => !(key in recorded));
  const pairsOneKey = onlyRecorded.length === 1 && onlyReplayed.length === 1
    && isGeneratedId(onlyRecorded[0]) && isGeneratedId(onlyReplayed[0]);
  if (pairsOneKey) {
    bindings.bind(onlyRecorded[0], onlyReplayed[0]);
    learnBindings(recorded[onlyRecorded[0]], replayed[onlyReplayed[0]], bindings);
  }
  for (const key of Object.keys(recorded)) {
    if (key in replayed) learnBindings(recorded[key], replayed[key], bindings);
  }
}

/** Stable JSON for comparing normalized values. */
export function canonical(value: unknown): string {
  return JSON.stringify(normalize(value)) ?? 'undefined';
}

/**
 * Compare a replayed value with the recorded one, learning id bindings first.
 * Returns the replayed value in the recording's ids, normalized, and whether it matches.
 */
export function matchRecorded(recorded: unknown, replayed: unknown, bindings: IdBindings): { matches: boolean; observed: unknown } {
  const expectedRaw = expandComparable(recorded);
  const actualRaw = expandComparable(replayed);
  learnBindings(expectedRaw, actualRaw, bindings);
  const observed = normalize(bindings.toRecorded(actualRaw));
  const expected = normalize(expectedRaw);
  return { matches: JSON.stringify(observed) === JSON.stringify(expected), observed };
}
