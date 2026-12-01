/**
 * The RTDB surface's location: the database path lives in the URL.
 *
 * The Data feature keeps the focused Firestore document in the route's `rest`
 * segments (`features/data/navigation.tsx`), so a document link is an ordinary
 * shareable Studio URL. The RTDB viewer follows the same rule: `/rtdb/a/b/c`
 * focuses `/a/b/c`, `/rtdb` alone focuses the root, and clicking a node in the
 * tree pushes the new path through the shell's one history facade
 * (`shell/router.ts`). Both directions read and write the same codec, so the
 * address bar always names the focused path and back/forward work.
 *
 * The listener links (`features/listeners/listener-links.ts`) and the command
 * palette's database results both build this route shape.
 */

import { useCallback, useSyncExternalStore } from 'react';
import { normalizeRtdbPath, rtdbPathSegments } from '@pyric/ui/rtdb';
import {
  currentPath,
  pushPath,
  subscribeToLocation,
} from '../../shell/router.js';

/** The shell tab the RTDB viewer lives behind. */
export const RTDB_TAB = 'rtdb';

/** The database path a routed location focuses. `/rtdb` alone is the root. */
export function rtdbPathForLocation(location: {
  readonly tab: string;
  readonly rest: readonly string[];
}): string {
  if (location.tab !== RTDB_TAB) return '/';
  return normalizeRtdbPath(location.rest.join('/'));
}

/** The active named RTDB instance in `?instance=`, or `undefined` when omitted/empty. */
export function rtdbInstanceForLocation(location: {
  readonly tab: string;
  readonly query?: Readonly<Record<string, string | undefined>>;
}): string | undefined {
  if (location.tab !== RTDB_TAB) return undefined;
  const raw = location.query?.instance;
  if (raw === undefined || raw === '') return undefined;
  return raw;
}

/** The routed target that focuses a database path (and optional named instance). */
export function routeForRtdbPath(
  path: string,
  instance?: string,
): {
  tab: string;
  rest: string[];
  query?: Record<string, string | undefined>;
} {
  const base = { tab: RTDB_TAB, rest: rtdbPathSegments(path) };
  if (instance === undefined || instance === '') return base;
  return { ...base, query: { instance } };
}

/**
 * Two-way bind the focused database path to the URL, preserving active query
 * state (such as `?instance=<name>`) while navigating within the RTDB viewer.
 * The snapshot is a plain string, so `useSyncExternalStore` needs no memoized
 * reference.
 */
export function useRoutedRtdbPath(): readonly [string, (path: string) => void] {
  const path = useSyncExternalStore(
    subscribeToLocation,
    () => rtdbPathForLocation(currentPath()),
    () => '/',
  );

  const navigate = useCallback((next: string) => {
    const loc = currentPath();
    const nextQuery: Record<string, string | undefined> =
      loc.tab === RTDB_TAB ? { ...loc.query } : {};
    const instance = rtdbInstanceForLocation(loc);
    if (instance === undefined) delete nextQuery.instance;
    else nextQuery.instance = instance;
    const hasQuery = Object.values(nextQuery).some((v) => v !== undefined && v !== '');
    const target = routeForRtdbPath(next);
    pushPath(hasQuery ? { ...target, query: nextQuery } : target);
  }, []);

  return [path, navigate] as const;
}

/**
 * Two-way bind the active sandbox RTDB instance (`?instance=<name>`, omitted
 * for the default instance) to the URL. Switching instances resets the routed
 * path to `/`, matching Firestore's `?database=` selector.
 */
export function useRoutedRtdbInstance(): readonly [
  string | undefined,
  (instance: string | undefined) => void,
] {
  const instance = useSyncExternalStore(
    subscribeToLocation,
    () => rtdbInstanceForLocation(currentPath()),
    () => undefined,
  );

  const setInstance = useCallback((next: string | undefined) => {
    const normalized = next === undefined || next === '' ? undefined : next;
    const loc = currentPath();
    const current = rtdbInstanceForLocation(loc);
    if (loc.tab === RTDB_TAB && current === normalized) return;
    const nextQuery: Record<string, string | undefined> =
      loc.tab === RTDB_TAB ? { ...loc.query } : {};
    if (normalized === undefined) {
      delete nextQuery.instance;
    } else {
      nextQuery.instance = normalized;
    }
    const hasQuery = Object.values(nextQuery).some((v) => v !== undefined && v !== '');
    pushPath(hasQuery ? { tab: RTDB_TAB, query: nextQuery } : { tab: RTDB_TAB });
  }, []);

  return [instance, setInstance] as const;
}
