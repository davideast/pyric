import type { DataSnapshot } from 'pyric/database';
import {
  RTDB_SNAPSHOT_ENCODING,
  type ResponseRtdbSnapshotEncoding,
} from '../protocol.js';

function hasAnyPriority(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(hasAnyPriority);
  if (Object.hasOwn(node, '.priority')) return true;
  const record = node as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (hasAnyPriority(record[key])) return true;
  }
  return false;
}

/** Serialize an RTDB `DataSnapshot` into the worker/bridge wire envelope. */
export function rtdbSnapToWire(
  snap: DataSnapshot,
  encoding: ResponseRtdbSnapshotEncoding = 'legacy',
): unknown {
  if (encoding === RTDB_SNAPSHOT_ENCODING) {
    // Compact form avoids the 4x duplication of legacy envelopes: child
    // entries carry only ordered keys + priorities (clients index into
    // `value` / `exportValue`), and `exportValue` is omitted whenever no node
    // in the subtree carries an explicit `.priority`.
    const entries: Array<{ key: string; priority: string | number | null }> = [];
    let hasPriority = snap.priority !== null;
    snap.forEach((child) => {
      if (child.key !== null) {
        if (child.priority !== null) hasPriority = true;
        entries.push({ key: child.key, priority: child.priority });
      }
    });
    const exportValue = snap.exportVal();
    if (!hasPriority) hasPriority = hasAnyPriority(exportValue);
    const wire: Record<string, unknown> = {
      key: snap.key,
      exists: snap.exists(),
      value: snap.val(),
      size: snap.size,
      priority: snap.priority,
      entries,
    };
    if (hasPriority) wire.exportValue = exportValue;
    return wire;
  }
  const entries: Array<{
    key: string;
    value: unknown;
    priority: string | number | null;
    exportValue: unknown;
  }> = [];
  snap.forEach((child) => {
    if (child.key !== null) {
      entries.push({
        key: child.key,
        value: child.val(),
        priority: child.priority,
        exportValue: child.exportVal(),
      });
    }
  });
  return {
    key: snap.key,
    exists: snap.exists(),
    value: snap.val(),
    size: snap.size,
    priority: snap.priority,
    exportValue: snap.exportVal(),
    entries,
  };
}
