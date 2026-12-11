/**
 * Path helpers for the Admin-SDK-compat Firestore wrapper.
 *
 * Ported verbatim from bench's `pilot/src/firestore-wrapper.ts`
 * (see the design rationale slice 2). Centralized
 * here so `doc-ref.ts`, `query.ts`, and `firestore.ts` share one
 * canonical segment-shape understanding — Admin SDK's even-segments-=-doc
 * /odd-segments-=-collection convention is enforced at the wrapper's
 * input boundary, before anything reaches `LocalEnvironment`.
 */

/**
 * Split a Firestore path into segments, dropping leading/trailing
 * slashes. Rejects paths containing `'//'` and empty inputs by returning
 * `['']` (downstream callers treat that as an invalid path via the *Path
 * predicates).
 */
export function pathSegments(path: string): string[] {
  if (typeof path !== 'string' || path.includes('//')) {
    return [''];
  }
  const trimmed = path.replace(/^\/+|\/+$/g, '');
  if (trimmed.length === 0) {
    return [''];
  }
  return trimmed.split('/');
}

/** Normalize a valid resource path by stripping leading and trailing slashes. */
export function normalizeResourcePath(path: string): string {
  return pathSegments(path).join('/');
}

/** Join a base path with a relative path segment, normalizing edge slashes while rejecting `'//'`. */
export function joinResourcePath(base: string, relative: string): string {
  if (typeof base !== 'string' || typeof relative !== 'string' || base.includes('//') || relative.includes('//')) {
    return '';
  }
  const baseTrimmed = base.replace(/^\/+|\/+$/g, '');
  const relTrimmed = relative.replace(/^\/+|\/+$/g, '');
  if (baseTrimmed.length === 0 || relTrimmed.length === 0) {
    return '';
  }
  return `${baseTrimmed}/${relTrimmed}`;
}

/**
 * True iff `path` has an even, non-zero segment count — Admin SDK's
 * shape rule for document paths (`collection/doc[/sub/doc]*`).
 */
export function isDocumentPath(path: string): boolean {
  const segs = pathSegments(path);
  return segs.length > 0 && segs.length % 2 === 0 && segs.every((s) => s.length > 0);
}

/**
 * True iff `path` has an odd segment count — Admin SDK's shape rule
 * for collection paths (`collection[/doc/sub]*`).
 */
export function isCollectionPath(path: string): boolean {
  const segs = pathSegments(path);
  return segs.length > 0 && segs.length % 2 === 1 && segs.every((s) => s.length > 0);
}

/**
 * Last segment of `path`. Used to derive `DocumentReference.id` /
 * `CollectionReference.id` from full paths.
 */
export function lastSegment(path: string): string {
  const segs = pathSegments(path);
  return segs[segs.length - 1] ?? '';
}

/**
 * Drop the trailing segment of a document path to get the collection
 * that contains it. Used by `DocumentReference.parent`.
 */
export function parentCollectionPath(docPath: string): string {
  const segs = pathSegments(docPath);
  return segs.slice(0, -1).join('/');
}
