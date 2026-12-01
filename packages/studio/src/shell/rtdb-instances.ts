/**
 * Known sandbox RTDB instances for Pyric Studio, combining `/__pyric/init.json`
 * (`databaseInstances`) with live worker snapshot catalog metadata so both
 * startup-configured targets and runtime, persisted, or lazily resolved named
 * instances appear in the sandbox RTDB viewer.
 */
import { useEffect, useMemo, useState } from 'react';
import {
  isDefaultDatabaseInstance,
  UNNAMED_DEFAULT_DATABASE_INSTANCE,
} from 'pyric/sandbox/internal';

import type { WorkerLivePlane } from '../clients/worker-live.js';
import { useServeInit, type ServeInitDatabaseInstances } from './serve-init.js';

export interface StudioRtdbInstanceEntry {
  /** Stable identifier (`defaultInstance` when known, `'default'` otherwise, or the named shard). */
  readonly id: string;
  /** Visible pill label (`<project>-default-rtdb`, sandbox fallback label, or named shard). */
  readonly label: string;
  /** Instance selector forwarded to `WorkerLivePlane` RTDB ops (`undefined` = default instance). */
  readonly selector: string | undefined;
  /** True for the sandbox's default instance. */
  readonly isDefault: boolean;
}

export interface WorkerRtdbInstancesMeta {
  readonly defaultInstance?: string;
  readonly projectId?: string;
  readonly named: readonly string[];
}

export interface StudioRtdbInstancesState {
  readonly defaultInstance: string | undefined;
  readonly projectId: string | undefined;
  readonly instances: readonly StudioRtdbInstanceEntry[];
  readonly hasNamedInstances: boolean;
}

const EMPTY_WORKER_META: WorkerRtdbInstancesMeta = { named: [] };

function normalizeKnownName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (raw.length === 0 || raw === UNNAMED_DEFAULT_DATABASE_INSTANCE) return undefined;
  return raw;
}

/** True when `candidate` names the sandbox's default RTDB instance (or omits an instance). */
export function isDefaultRtdbInstanceName(
  candidate: string | undefined | null,
  defaultInstance: string | undefined,
  projectId: string | undefined,
): boolean {
  if (
    candidate === undefined ||
    candidate === null ||
    candidate === '' ||
    candidate === UNNAMED_DEFAULT_DATABASE_INSTANCE
  ) {
    return true;
  }
  if (defaultInstance !== undefined && candidate === defaultInstance) return true;
  if (projectId !== undefined && isDefaultDatabaseInstance(candidate, projectId)) return true;
  return false;
}

/** Extract `rtdbInstances` metadata defensively from a worker `getSnapshot()` result. */
export function parseWorkerRtdbInstances(snapshot: unknown): WorkerRtdbInstancesMeta {
  if (typeof snapshot !== 'object' || snapshot === null) return EMPTY_WORKER_META;
  const raw = (snapshot as { rtdbInstances?: unknown }).rtdbInstances;
  if (typeof raw !== 'object' || raw === null) return EMPTY_WORKER_META;
  const record = raw as { defaultInstance?: unknown; projectId?: unknown; named?: unknown };
  const defaultInstance = normalizeKnownName(record.defaultInstance);
  const projectId = normalizeKnownName(record.projectId);
  const named = Array.isArray(record.named)
    ? record.named
        .map((item) => normalizeKnownName(item))
        .filter((item): item is string => item !== undefined)
    : [];
  if (defaultInstance === undefined && projectId === undefined && named.length === 0) {
    return EMPTY_WORKER_META;
  }
  return {
    ...(defaultInstance !== undefined ? { defaultInstance } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    named,
  };
}

function sameWorkerMeta(a: WorkerRtdbInstancesMeta, b: WorkerRtdbInstancesMeta): boolean {
  if (a.defaultInstance !== b.defaultInstance) return false;
  if (a.projectId !== b.projectId) return false;
  if (a.named.length !== b.named.length) return false;
  return a.named.every((name, idx) => name === b.named[idx]);
}

function servedRuleNames(served: ServeInitDatabaseInstances | null | undefined): string[] {
  const rules = served?.rules;
  if (typeof rules !== 'object' || rules === null || Array.isArray(rules)) return [];
  return Object.keys(rules);
}

/** Merge `/__pyric/init.json` `databaseInstances` with live worker catalog metadata. */
export function mergeStudioRtdbInstances(
  served: ServeInitDatabaseInstances | null | undefined,
  worker: WorkerRtdbInstancesMeta,
  fallbackDefaultLabel: string,
): StudioRtdbInstancesState {
  const defaultInstance =
    normalizeKnownName(worker.defaultInstance) ?? normalizeKnownName(served?.defaultInstance);
  const projectId =
    normalizeKnownName(worker.projectId) ?? normalizeKnownName(served?.projectId);

  const namedSet = new Set<string>();
  for (const raw of [...servedRuleNames(served), ...worker.named]) {
    const name = normalizeKnownName(raw);
    if (name === undefined) continue;
    if (isDefaultRtdbInstanceName(name, defaultInstance, projectId)) continue;
    namedSet.add(name);
  }
  const sortedNamed = [...namedSet].sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  );

  const defaultEntry: StudioRtdbInstanceEntry = {
    id: defaultInstance ?? 'default',
    label: defaultInstance ?? fallbackDefaultLabel,
    selector: undefined,
    isDefault: true,
  };
  const namedEntries: StudioRtdbInstanceEntry[] = sortedNamed.map((name) => ({
    id: name,
    label: name,
    selector: name,
    isDefault: false,
  }));

  return {
    defaultInstance,
    projectId,
    instances: [defaultEntry, ...namedEntries],
    hasNamedInstances: namedEntries.length > 0,
  };
}

/** Reactive catalog of default + named RTDB instances for Studio's sandbox RTDB surface. */
export function useStudioRtdbInstances(
  live: WorkerLivePlane,
  fallbackDefaultLabel: string,
): StudioRtdbInstancesState {
  const serve = useServeInit();
  const [workerMeta, setWorkerMeta] = useState<WorkerRtdbInstancesMeta>(EMPTY_WORKER_META);

  useEffect(() => {
    let alive = true;
    let inFlight = false;
    let followUp = false;

    const refresh = () => {
      if (!alive) return;
      if (inFlight) {
        followUp = true;
        return;
      }
      inFlight = true;
      live
        .getSnapshot()
        .then((snap) => {
          if (!alive) return;
          const next = parseWorkerRtdbInstances(snap);
          setWorkerMeta((prev) => (sameWorkerMeta(prev, next) ? prev : next));
        })
        .catch(() => {
          /* best-effort */
        })
        .finally(() => {
          inFlight = false;
          if (alive && followUp) {
            followUp = false;
            refresh();
          }
        });
    };

    refresh();
    const unsubFeed = live.feed.subscribe(() => refresh());

    // Refresh when a connected client set changes (e.g. an app tab connects and
    // lazily resolves pending `.firebaserc` database targets via `appConfig`),
    // skipping routine heartbeats with identical client ids.
    let prevPresenceKey: string | null = null;
    const unsubPresence = live.subscribePresence((snapshot) => {
      const key = snapshot.clients
        .map((client) => client.clientId)
        .sort()
        .join('\0');
      if (prevPresenceKey === null) {
        prevPresenceKey = key;
        return;
      }
      if (key !== prevPresenceKey) {
        prevPresenceKey = key;
        refresh();
      }
    });

    const hasWindowFocus =
      typeof window !== 'undefined' &&
      typeof window.addEventListener === 'function' &&
      typeof window.removeEventListener === 'function';
    if (hasWindowFocus) {
      window.addEventListener('focus', refresh);
    }

    return () => {
      alive = false;
      unsubFeed();
      unsubPresence();
      if (hasWindowFocus) {
        window.removeEventListener('focus', refresh);
      }
    };
  }, [live]);

  const served = serve.status === 'ready' ? serve.payload.databaseInstances : null;
  return useMemo(
    () => mergeStudioRtdbInstances(served, workerMeta, fallbackDefaultLabel),
    [served, workerMeta, fallbackDefaultLabel],
  );
}
