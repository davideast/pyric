/**
 * Per-sandbox Lamport logical clock and per-key write-stamp registry for
 * deterministic concurrent-writer convergence across same-origin tabs/iframes.
 *
 * Key spaces:
 *   - Firestore documents: `fs:<databaseId>:<docPath>`
 *   - Realtime Database values: `rtdb:<instance>:<normalizedPath>`
 *   - Realtime Database priorities: `rtdb-prio:<instance>:<normalizedPath>`
 *   - Auth user pool entries: `auth:user:<uid>` and `auth:revoked:<uid>`
 *
 * Ordering rule:
 *   `compareStamps(a, b)` orders by `lamport` ascending, breaking ties
 *   lexicographically on `origin`. Seeded fixture keys carry `SEED_STAMP`
 *   (`{ lamport: 0, origin: '' }`), which loses to every live write
 *   (`lamport >= 1`).
 */

import type { WriteStamp } from './protocol.js';

export const SEED_STAMP: WriteStamp = Object.freeze({ lamport: 0, origin: '' });

/** Strict total order on `(lamport, origin)` pairs: higher `lamport` wins, then lexicographical `origin`. */
export function compareStamps(a: WriteStamp, b: WriteStamp): number {
  if (a.lamport !== b.lamport) {
    return a.lamport < b.lamport ? -1 : 1;
  }
  if (a.origin === b.origin) return 0;
  return a.origin < b.origin ? -1 : 1;
}

/** Runtime validation guard for serialized `WriteStamp` payloads. */
export function isWriteStamp(value: unknown): value is WriteStamp {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as WriteStamp).lamport === 'number' &&
    Number.isFinite((value as WriteStamp).lamport) &&
    (value as WriteStamp).lamport >= 0 &&
    typeof (value as WriteStamp).origin === 'string'
  );
}

// ─── Key canonicalization ─────────────────────────────────────────────────

export function normalizeFirestorePath(path: string): string {
  return path.replace(/^\/+|\/+$/g, '');
}

export function firestoreStampKey(path: string, databaseId?: string): string {
  const dbId = !databaseId || databaseId === '(default)' ? '(default)' : databaseId;
  return `fs:${dbId}:${normalizeFirestorePath(path)}`;
}

export function normalizeRtdbPath(path: string): string {
  if (path === '' || path === '/') return '/';
  const segs = path.split('/').filter((s) => s.length > 0);
  return segs.length === 0 ? '/' : `/${segs.join('/')}`;
}

export function rtdbInstanceKey(instance: string | undefined): string {
  return instance !== undefined && instance.length > 0 ? instance : '(default)';
}

export function rtdbStampKey(instance: string | undefined, path: string): string {
  return `rtdb:${rtdbInstanceKey(instance)}:${normalizeRtdbPath(path)}`;
}

export function rtdbPriorityStampKey(instance: string | undefined, path: string): string {
  return `rtdb-prio:${rtdbInstanceKey(instance)}:${normalizeRtdbPath(path)}`;
}

export function authUserStampKey(uid: string): string {
  return `auth:user:${uid}`;
}

export function authRevokedStampKey(uid: string): string {
  return `auth:revoked:${uid}`;
}

// ─── RTDB path hierarchy helpers ──────────────────────────────────────────

function rtdbAncestorsAndSelf(normalizedPath: string): string[] {
  if (normalizedPath === '/') return ['/'];
  const segs = normalizedPath.slice(1).split('/');
  const out = ['/'];
  let current = '';
  for (const seg of segs) {
    current += `/${seg}`;
    out.push(current);
  }
  return out;
}

export function isStrictRtdbDescendant(ancestor: string, candidate: string): boolean {
  if (ancestor === '/') {
    return candidate !== '/' && candidate.startsWith('/');
  }
  return candidate.startsWith(`${ancestor}/`);
}

function isSameOrRtdbDescendant(ancestor: string, candidate: string): boolean {
  return candidate === ancestor || isStrictRtdbDescendant(ancestor, candidate);
}

function rtdbSegmentCount(normalizedPath: string): number {
  if (normalizedPath === '/') return 0;
  return normalizedPath.slice(1).split('/').length;
}

function compareRtdbPathsShallowFirst(a: string, b: string): number {
  const diff = rtdbSegmentCount(a) - rtdbSegmentCount(b);
  if (diff !== 0) return diff;
  return a < b ? -1 : a > b ? 1 : 0;
}

// ─── Lamport clock & stamp map ────────────────────────────────────────────

export interface TabSyncClock {
  /** Current Lamport logical clock counter (starts at `0`). */
  current(): number;
  /** Increment Lamport clock (`lamport += 1`) and return `{ lamport, origin }`. */
  next(): WriteStamp;
  /** Advance `lamport = Math.max(lamport, stamp.lamport)` without applying a write. */
  observe(stamp: WriteStamp | undefined): void;
  /**
   * Resolve an incoming message's stamp and advance `lamport` BEFORE any LWW
   * acceptance decision. If a legacy message omits `stamp`, synthesizes a fresh
   * monotonic stamp under `fallbackOrigin`.
   */
  resolveIncoming(stamp: WriteStamp | undefined, fallbackOrigin: string): WriteStamp;
  get(key: string): WriteStamp | undefined;
  /** True iff no prior stamp exists for `key` OR `compareStamps(incoming, prev) > 0`. */
  shouldAccept(key: string, incoming: WriteStamp): boolean;
  record(key: string, stamp: WriteStamp): void;
  recordSeedIfMissing(key: string): void;
  hasKeyWithPrefix(prefix: string): boolean;
  /** Maximum stamp across `path` and every ancestor up to `'/'` for RTDB `instance`. */
  effectiveRtdbStamp(instance: string | undefined, path: string): WriteStamp | undefined;
  /** Maximum stamp across `rtdb-prio` at `path` and `effectiveRtdbStamp(instance, path)`. */
  effectiveRtdbPriorityStamp(instance: string | undefined, path: string): WriteStamp | undefined;
  /** Record a value write at `path` and prune strictly-older/equal descendant stamps. */
  recordRtdbWrite(instance: string | undefined, path: string, stamp: WriteStamp): void;
  /** Record a priority-only write at `path`. */
  recordRtdbPriorityWrite(instance: string | undefined, path: string, stamp: WriteStamp): void;
  /** Return maximal descendant paths under `path` whose recorded value stamp exceeds `stamp`. */
  findNewerRtdbDescendants(instance: string | undefined, path: string, stamp: WriteStamp): string[];
  /** Return node paths at/under `path` (outside `excludedRoots`) whose priority stamp exceeds `stamp`. */
  findNewerRtdbPriorities(
    instance: string | undefined,
    path: string,
    stamp: WriteStamp,
    excludedRoots: readonly string[],
  ): string[];
  /** Export a plain-object copy of every recorded stamp for `state` messages. */
  exportStamps(): Record<string, WriteStamp>;
  /** Adopt a peer's Lamport clock and stamps on late-join `state` hydration. */
  adoptState(
    peerLamport: number | undefined,
    peerStamps: Readonly<Record<string, WriteStamp>> | undefined,
    replace: boolean,
  ): void;
}

export function createTabSyncClock(originId: string): TabSyncClock {
  let lamport = 0;
  const stamps = new Map<string, WriteStamp>();

  const observe = (stamp: WriteStamp | undefined): void => {
    if (isWriteStamp(stamp) && stamp.lamport > lamport) {
      lamport = stamp.lamport;
    }
  };

  const effectiveRtdbStamp = (
    instance: string | undefined,
    path: string,
  ): WriteStamp | undefined => {
    const norm = normalizeRtdbPath(path);
    const prefix = `rtdb:${rtdbInstanceKey(instance)}:`;
    let best: WriteStamp | undefined;
    for (const anc of rtdbAncestorsAndSelf(norm)) {
      const candidate = stamps.get(`${prefix}${anc}`);
      if (candidate !== undefined && (best === undefined || compareStamps(candidate, best) > 0)) {
        best = candidate;
      }
    }
    return best;
  };

  return {
    current(): number {
      return lamport;
    },

    next(): WriteStamp {
      lamport += 1;
      return { lamport, origin: originId };
    },

    observe,

    resolveIncoming(stamp: WriteStamp | undefined, fallbackOrigin: string): WriteStamp {
      if (isWriteStamp(stamp)) {
        observe(stamp);
        return { lamport: stamp.lamport, origin: stamp.origin };
      }
      lamport += 1;
      return { lamport, origin: fallbackOrigin };
    },

    get(key: string): WriteStamp | undefined {
      return stamps.get(key);
    },

    shouldAccept(key: string, incoming: WriteStamp): boolean {
      const prev = stamps.get(key);
      return prev === undefined || compareStamps(incoming, prev) > 0;
    },

    record(key: string, stamp: WriteStamp): void {
      stamps.set(key, stamp);
    },

    recordSeedIfMissing(key: string): void {
      if (!stamps.has(key)) {
        stamps.set(key, SEED_STAMP);
      }
    },

    hasKeyWithPrefix(prefix: string): boolean {
      for (const key of stamps.keys()) {
        if (key.startsWith(prefix)) return true;
      }
      return false;
    },

    effectiveRtdbStamp,

    effectiveRtdbPriorityStamp(
      instance: string | undefined,
      path: string,
    ): WriteStamp | undefined {
      const valueStamp = effectiveRtdbStamp(instance, path);
      const prioStamp = stamps.get(rtdbPriorityStampKey(instance, path));
      if (prioStamp === undefined) return valueStamp;
      if (valueStamp === undefined) return prioStamp;
      return compareStamps(prioStamp, valueStamp) > 0 ? prioStamp : valueStamp;
    },

    recordRtdbWrite(instance: string | undefined, path: string, stamp: WriteStamp): void {
      const norm = normalizeRtdbPath(path);
      const inst = rtdbInstanceKey(instance);
      const valPrefix = `rtdb:${inst}:`;
      const prioPrefix = `rtdb-prio:${inst}:`;

      for (const [key, prev] of [...stamps.entries()]) {
        if (key.startsWith(valPrefix)) {
          const candidate = key.slice(valPrefix.length);
          if (isStrictRtdbDescendant(norm, candidate) && compareStamps(prev, stamp) <= 0) {
            stamps.delete(key);
          }
        } else if (key.startsWith(prioPrefix)) {
          const candidate = key.slice(prioPrefix.length);
          if (isSameOrRtdbDescendant(norm, candidate) && compareStamps(prev, stamp) <= 0) {
            stamps.delete(key);
          }
        }
      }
      stamps.set(`${valPrefix}${norm}`, stamp);
    },

    recordRtdbPriorityWrite(instance: string | undefined, path: string, stamp: WriteStamp): void {
      stamps.set(rtdbPriorityStampKey(instance, path), stamp);
    },

    findNewerRtdbDescendants(
      instance: string | undefined,
      path: string,
      stamp: WriteStamp,
    ): string[] {
      const norm = normalizeRtdbPath(path);
      const valPrefix = `rtdb:${rtdbInstanceKey(instance)}:`;
      const candidates: string[] = [];

      for (const [key, prev] of stamps.entries()) {
        if (!key.startsWith(valPrefix)) continue;
        const candidate = key.slice(valPrefix.length);
        if (isStrictRtdbDescendant(norm, candidate) && compareStamps(prev, stamp) > 0) {
          candidates.push(candidate);
        }
      }
      if (candidates.length <= 1) return candidates;

      candidates.sort(compareRtdbPathsShallowFirst);
      const maximal: string[] = [];
      for (const candidate of candidates) {
        if (!maximal.some((kept) => isStrictRtdbDescendant(kept, candidate))) {
          maximal.push(candidate);
        }
      }
      return maximal;
    },

    findNewerRtdbPriorities(
      instance: string | undefined,
      path: string,
      stamp: WriteStamp,
      excludedRoots: readonly string[],
    ): string[] {
      const norm = normalizeRtdbPath(path);
      const prioPrefix = `rtdb-prio:${rtdbInstanceKey(instance)}:`;
      const out: string[] = [];

      for (const [key, prev] of stamps.entries()) {
        if (!key.startsWith(prioPrefix)) continue;
        const candidate = key.slice(prioPrefix.length);
        if (!isSameOrRtdbDescendant(norm, candidate)) continue;
        if (compareStamps(prev, stamp) <= 0) continue;
        if (excludedRoots.some((root) => isSameOrRtdbDescendant(root, candidate))) continue;
        out.push(candidate);
      }
      out.sort(compareRtdbPathsShallowFirst);
      return out;
    },

    exportStamps(): Record<string, WriteStamp> {
      const out: Record<string, WriteStamp> = {};
      for (const [key, stamp] of stamps.entries()) {
        out[key] = { lamport: stamp.lamport, origin: stamp.origin };
      }
      return out;
    },

    adoptState(
      peerLamport: number | undefined,
      peerStamps: Readonly<Record<string, WriteStamp>> | undefined,
      replace: boolean,
    ): void {
      if (typeof peerLamport === 'number' && Number.isFinite(peerLamport) && peerLamport > lamport) {
        lamport = peerLamport;
      }
      if (replace) {
        stamps.clear();
      }
      if (peerStamps && typeof peerStamps === 'object') {
        for (const [key, stamp] of Object.entries(peerStamps)) {
          if (!isWriteStamp(stamp)) continue;
          if (stamp.lamport > lamport) lamport = stamp.lamport;
          const copy: WriteStamp = { lamport: stamp.lamport, origin: stamp.origin };
          if (replace || !stamps.has(key)) {
            stamps.set(key, copy);
          }
        }
      }
    },
  };
}
