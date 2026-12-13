import { captureIndexQuery, captureDatabaseIndexQuery, sdkActivity, type SdkActivityHandle, type SdkActivityRecord } from 'pyric/sandbox/internal';
import { activityValue, activityStructuralIdentity } from 'pyric/firestore/internal';
import { emitClientDatabaseLog, queryIdentifier } from 'pyric/database/internal';
import type { ListenerOwner } from 'pyric/sandbox';
import type { DocRefHandle, CollRefHandle, QueryHandle } from './handles.js';
import type { QueryConstraintDescriptor, FilterConstraintDescriptor } from '../protocol.js';
import { targetParts, type RtdbTarget } from './rtdb-references.js';
import { pageListenerOwners } from './listener-owners.js';

function filter(value: FilterConstraintDescriptor): unknown {
  if (value.kind === 'where') return { ...value, value: activityValue(value.value) };
  return { kind: value.kind, filters: value.filters.map(filter) };
}
function constraint(value: QueryConstraintDescriptor): unknown {
  if (value.kind === 'where' || value.kind === 'and' || value.kind === 'or') return filter(value);
  if ('values' in value) return { ...value, values: value.values.map(activityValue) };
  return value;
}
const CURSOR_KINDS = new Set(['startAt', 'startAfter', 'endAt', 'endBefore']);

function activityAggregateFields(spec: unknown): string[] {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) return [];
  const out = new Set<string>();
  const escape = (seg: string): string => /^[A-Za-z_][A-Za-z0-9_]*$/.test(seg)
    ? seg
    : `\`${seg.replace(/\\/g, '\\\\').replace(/`/g, '\\`')}\``;
  for (const entry of Object.values(spec as Record<string, unknown>)) {
    if (entry === null || typeof entry !== 'object') continue;
    const typed = entry as { kind?: unknown; field?: unknown; path?: unknown };
    if (typed.kind !== 'sum' && typed.kind !== 'average') continue;
    if (Array.isArray(typed.path) && typed.path.every((seg) => typeof seg === 'string' && seg.length > 0)) {
      out.add((typed.path as string[]).map(escape).join('.'));
    } else if (typeof typed.field === 'string' && typed.field.length > 0) {
      const parts = typed.field.split('.');
      out.add(parts.every((part) => part.length > 0) ? parts.map(escape).join('.') : typed.field);
    }
  }
  return [...out].sort();
}

export function beginWorkerFirestoreActivity(
  target: DocRefHandle | CollRefHandle | QueryHandle,
  method: string,
  kind: SdkActivityRecord['kind'],
  owners: readonly ListenerOwner[] | undefined = pageListenerOwners(undefined),
  aggregateSpec?: unknown,
): SdkActivityHandle {
  const descriptor = target.descriptor;
  const base = descriptor.__ref === 'query' ? descriptor.source : descriptor;
  const path = base.__ref === 'group' ? base.collectionId : base.path;
  const constraints = descriptor.__ref === 'query' ? descriptor.constraints : [];
  const aggregateFields = aggregateSpec === undefined ? undefined : activityAggregateFields(aggregateSpec);
  return sdkActivity.begin({
    app: target.port, method, kind, owners,
    source: {
      service: 'firestore', target: path, isQuery: descriptor.__ref !== 'doc',
      ...(descriptor.__ref === 'doc' ? {} : {
        indexQuery: captureIndexQuery(
          path,
          base.__ref === 'group',
          constraints.filter(item => ['where', 'and', 'or'].includes(item.kind)),
          constraints.filter(item => item.kind === 'orderBy').map(item => ({ ...item, direction: item.direction ?? 'asc' })),
          {
            ...(aggregateFields !== undefined ? { aggregateFields } : {}),
            limitToLast: constraints.filter(item => item.kind === 'limit' || item.kind === 'limitToLast').at(-1)?.kind === 'limitToLast',
            hasCursor: constraints.some(item => CURSOR_KINDS.has(item.kind)),
          },
        ),
      }),
      key: activityStructuralIdentity({
        base,
        constraints: descriptor.__ref === 'query' ? descriptor.constraints.map(constraint) : [],
        ...(aggregateFields !== undefined ? { aggregateFields } : {}),
      }),
    },
  });
}
export function beginWorkerDatabaseActivity(
  target: RtdbTarget,
  method: string,
  kind: SdkActivityRecord['kind'],
  owners: readonly ListenerOwner[] | undefined = pageListenerOwners(undefined),
): SdkActivityHandle {
  const { ref, query } = targetParts(target);
  emitClientDatabaseLog(method, ref.path);
  return sdkActivity.begin({
    app: ref.port, method, kind, owners,
    source: { service: 'database', target: ref.path, isQuery: !!query,
      ...(query ? { indexQuery: captureDatabaseIndexQuery(ref.path, query) } : {}),
      key: JSON.stringify(ref.instance?.name === undefined
        ? [ref.path, query ? queryIdentifier(query) : 'default']
        : [ref.instance.name, ref.path, query ? queryIdentifier(query) : 'default']),
    },
  });
}
