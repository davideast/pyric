/**
 * Field-path normalization and effective index enumeration (configured
 * composites plus automatic/overridden single-field indexes) shared by
 * Firestore index requirement analysis.
 */
import type { IndexesConfig, IndexFieldOrder } from '../../indexes/types.js';
import { compareUtf8Strings } from './utf8-order.js';

export const INDEX_KEY_FIELD = '__name__';
const SIMPLE_SEGMENT = /^[_a-zA-Z][_a-zA-Z0-9]*$/;

export interface IndexSegment {
  readonly field: string;
  readonly mode: 'ASCENDING' | 'DESCENDING' | 'CONTAINS';
}

export interface EffectiveIndex {
  readonly segments: readonly IndexSegment[];
  readonly basis: 'automatic' | 'configured';
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/** Parse dotted and/or backtick-escaped field paths; returns null when malformed or empty. */
export function parseIndexFieldSegments(path: string): string[] | null {
  if (path.length === 0) return null;
  if (!path.includes('`')) {
    const parts = path.split('.');
    return parts.every((part) => part.length > 0) ? parts : null;
  }
  const segments: string[] = [];
  let current = '';
  let quoted = false;
  let sawQuoted = false;
  for (let i = 0; i < path.length; i += 1) {
    const ch = path[i];
    if (quoted) {
      if (ch === '\\') {
        if (i + 1 >= path.length) return null;
        current += path[++i];
      } else if (ch === '`') {
        quoted = false;
        sawQuoted = true;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '`') {
      if (current.length > 0 || sawQuoted) return null;
      quoted = true;
    } else if (ch === '.') {
      if (current.length === 0) return null;
      segments.push(current);
      current = '';
      sawQuoted = false;
    } else {
      if (sawQuoted) return null;
      current += ch;
    }
  }
  if (quoted || current.length === 0) return null;
  segments.push(current);
  return segments;
}

export function canonicalIndexFieldPath(segments: readonly string[]): string {
  return segments
    .map((segment) => {
      const escaped = segment.replace(/\\/g, '\\\\').replace(/`/g, '\\`');
      return SIMPLE_SEGMENT.test(escaped) ? escaped : `\`${escaped}\``;
    })
    .join('.');
}

export function normalizeIndexField(path: string): string | null {
  const segments = parseIndexFieldSegments(path);
  return segments === null ? null : canonicalIndexFieldPath(segments);
}

export function compareCanonicalFields(a: string, b: string): number {
  const left = parseIndexFieldSegments(a) ?? [a];
  const right = parseIndexFieldSegments(b) ?? [b];
  const len = Math.min(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    const cmp = compareUtf8Strings(left[i]!, right[i]!);
    if (cmp !== 0) return cmp;
  }
  return left.length - right.length;
}

function isPrefixSegments(prefix: readonly string[], full: readonly string[]): boolean {
  if (prefix.length > full.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (prefix[i] !== full[i]) return false;
  }
  return true;
}

/** Whether `mode` on `field` is enabled as an automatic or overridden single-field index. */
export function hasAutomaticIndex(
  config: IndexesConfig,
  collectionGroup: string,
  queryScope: 'COLLECTION' | 'COLLECTION_GROUP',
  field: string,
  mode: IndexSegment['mode'],
): boolean {
  const targetSegments = parseIndexFieldSegments(field);
  if (targetSegments === null) return false;
  let bestDepth = -1;
  let bestIndexes: unknown[] | undefined;
  for (const raw of config.fieldOverrides ?? []) {
    const entry = asObject(raw);
    if (!entry || entry.collectionGroup !== collectionGroup || typeof entry.fieldPath !== 'string') continue;
    if (!Array.isArray(entry.indexes)) continue;
    let depth = -1;
    if (entry.fieldPath === '*') {
      depth = 0;
    } else {
      const candidate = parseIndexFieldSegments(entry.fieldPath);
      if (candidate !== null && isPrefixSegments(candidate, targetSegments)) {
        depth = candidate.length;
      }
    }
    if (depth > bestDepth) {
      bestDepth = depth;
      bestIndexes = entry.indexes;
    }
  }
  if (bestIndexes === undefined) return queryScope === 'COLLECTION';
  return bestIndexes.some((raw) => {
    const index = asObject(raw);
    if (!index || index.queryScope !== queryScope) return false;
    if (mode === 'CONTAINS') return index.arrayConfig === 'CONTAINS';
    return index.order === mode && index.arrayConfig === undefined && index.vectorConfig === undefined;
  });
}

function configuredEffectiveIndexes(
  config: IndexesConfig,
  collectionGroup: string,
  queryScope: 'COLLECTION' | 'COLLECTION_GROUP',
): EffectiveIndex[] {
  const out: EffectiveIndex[] = [];
  for (const entry of config.indexes) {
    if (entry.collectionGroup !== collectionGroup || entry.queryScope !== queryScope) continue;
    if (entry.apiScope === 'DATASTORE_MODE_API' || entry.apiScope === 'MONGODB_COMPATIBLE_API') continue;
    if (entry.density === 'SPARSE_ANY') continue;
    const segments: IndexSegment[] = [];
    let valid = Array.isArray(entry.fields) && entry.fields.length > 0;
    let hasName = false;
    let lastOrder: IndexFieldOrder = 'ASCENDING';
    if (valid) {
      for (const field of entry.fields) {
        if (!field || field.vectorConfig !== undefined || typeof field.fieldPath !== 'string') {
          valid = false;
          break;
        }
        const normalized = normalizeIndexField(field.fieldPath);
        if (normalized === null) { valid = false; break; }
        if (field.arrayConfig === 'CONTAINS' && field.order === undefined) {
          segments.push({ field: normalized, mode: 'CONTAINS' });
        } else if ((field.order === 'ASCENDING' || field.order === 'DESCENDING') && field.arrayConfig === undefined) {
          segments.push({ field: normalized, mode: field.order });
          lastOrder = field.order;
          if (normalized === INDEX_KEY_FIELD) hasName = true;
        } else {
          valid = false;
          break;
        }
      }
    }
    if (!valid) continue;
    if (!hasName) segments.push({ field: INDEX_KEY_FIELD, mode: lastOrder });
    out.push({ segments, basis: 'configured' });
  }
  return out;
}

export function buildEffectiveIndexes(
  config: IndexesConfig,
  collectionGroup: string,
  queryScope: 'COLLECTION' | 'COLLECTION_GROUP',
  touchedFields: ReadonlySet<string>,
): EffectiveIndex[] {
  const out = configuredEffectiveIndexes(config, collectionGroup, queryScope);
  out.push({ segments: [{ field: INDEX_KEY_FIELD, mode: 'ASCENDING' }], basis: 'automatic' });
  out.push({ segments: [{ field: INDEX_KEY_FIELD, mode: 'DESCENDING' }], basis: 'automatic' });
  for (const field of touchedFields) {
    if (field === INDEX_KEY_FIELD) continue;
    if (hasAutomaticIndex(config, collectionGroup, queryScope, field, 'ASCENDING')) {
      out.push({ segments: [{ field, mode: 'ASCENDING' }, { field: INDEX_KEY_FIELD, mode: 'ASCENDING' }], basis: 'automatic' });
    }
    if (hasAutomaticIndex(config, collectionGroup, queryScope, field, 'DESCENDING')) {
      out.push({ segments: [{ field, mode: 'DESCENDING' }, { field: INDEX_KEY_FIELD, mode: 'DESCENDING' }], basis: 'automatic' });
    }
    if (hasAutomaticIndex(config, collectionGroup, queryScope, field, 'CONTAINS')) {
      out.push({ segments: [{ field, mode: 'CONTAINS' }, { field: INDEX_KEY_FIELD, mode: 'ASCENDING' }], basis: 'automatic' });
    }
  }
  return out;
}
