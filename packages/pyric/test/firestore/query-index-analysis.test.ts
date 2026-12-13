import { expect, test } from 'bun:test';
import { analyzeIndexQuery, captureIndexQuery, readIndexConfig } from '../../src/indexes/query-analysis.js';

const empty = { indexes: [], fieldOverrides: [] };
const query = () => captureIndexQuery('teams/north/projects', false, [{ kind: 'where', field: 'status', op: '==' }], [{ field: 'createdAt', direction: 'desc' }]);

test('captures fields without accessing query operands', () => {
  const captured = captureIndexQuery('projects', false, [{ kind: 'where', field: 'owner', op: '==', get value() { throw new Error('private operand'); } }], []);
  expect(JSON.stringify(captured)).not.toContain('value');
  expect(captured.filters).toEqual([{ field: 'owner', op: '==' }]);
});
test('multiple equality filters use automatic index merging', () => {
  const captured = captureIndexQuery('projects', false, ['owner', 'status'].map(field => ({ kind: 'where', field, op: '==' })), []);
  expect(analyzeIndexQuery(captured, empty)).toEqual({ status: 'covered', basis: 'automatic' });
});
test('filter and sort on different fields produce a precise local addition', () => {
  const finding = analyzeIndexQuery(query(), empty);
  expect(finding).toEqual({ status: 'missing', index: { collectionGroup: 'projects', queryScope: 'COLLECTION', fields: [{ fieldPath: 'status', order: 'ASCENDING' }, { fieldPath: 'createdAt', order: 'DESCENDING' }] } });
  if (finding.status !== 'missing') throw new Error('Expected an index');
  expect(analyzeIndexQuery(query(), { indexes: [finding.index] })).toEqual({ status: 'covered', basis: 'configured' });
  expect(analyzeIndexQuery(query(), { indexes: [{ ...finding.index, queryScope: 'COLLECTION_GROUP' }] }).status).toBe('missing');
});
test('missing connection never claims that an index is absent', () => {
  expect(analyzeIndexQuery(query(), null).status).toBe('unavailable');
});
test('OR and multiple range shapes analyze precise composite requirements', () => {
  const emptyOr = captureIndexQuery('projects', false, [{ kind: 'or', filters: [] }], []);
  expect(analyzeIndexQuery(emptyOr, empty)).toEqual({ status: 'covered', basis: 'automatic' });

  const eqOr = captureIndexQuery('projects', false, [{
    kind: 'or',
    filters: [{ kind: 'where', field: 'a', op: '==' }, { kind: 'where', field: 'b', op: '==' }],
  }], []);
  expect(analyzeIndexQuery(eqOr, empty)).toEqual({ status: 'covered', basis: 'automatic' });

  // `b > _` adds an implicit orderBy(b) shared by the `a == _` branch.
  const eqOrRange = captureIndexQuery('projects', false, [{
    kind: 'or',
    filters: [{ kind: 'where', field: 'a', op: '==' }, { kind: 'where', field: 'b', op: '>' }],
  }], []);
  const abAsc = [{ fieldPath: 'a', order: 'ASCENDING' as const }, { fieldPath: 'b', order: 'ASCENDING' as const }];
  expect(analyzeIndexQuery(eqOrRange, empty)).toMatchObject({ status: 'missing', index: { fields: abAsc } });

  const rangeOr = captureIndexQuery('projects', false, [{
    kind: 'or',
    filters: [{ kind: 'where', field: 'a', op: '>' }, { kind: 'where', field: 'b', op: '>' }],
  }], []);
  expect(analyzeIndexQuery(rangeOr, empty)).toMatchObject({ status: 'missing', index: { fields: abAsc } });

  const ranges = captureIndexQuery('projects', false, ['b', 'a'].map(field => ({ kind: 'where', field, op: '>' })), []);
  const missingRanges = analyzeIndexQuery(ranges, empty);
  expect(missingRanges).toMatchObject({ status: 'missing', index: { fields: abAsc } });
  if (missingRanges.status !== 'missing') throw new Error('Expected missing composite');
  expect(analyzeIndexQuery(ranges, { indexes: [missingRanges.index] })).toEqual({ status: 'covered', basis: 'configured' });
});
test('inequality operators, __name__ desc, and limitToLast flipping are analyzed', () => {
  const notEqPlusSort = captureIndexQuery('projects', false, [{ kind: 'where', field: 'status', op: '!=' }], [{ field: 'createdAt', direction: 'desc' }]);
  expect(analyzeIndexQuery(notEqPlusSort, empty)).toMatchObject({
    status: 'missing',
    index: { fields: [{ fieldPath: 'createdAt', order: 'DESCENDING' }, { fieldPath: 'status', order: 'DESCENDING' }] },
  });

  const inAndNotIn = captureIndexQuery('projects', false, [
    { kind: 'where', field: 'region', op: 'in' },
    { kind: 'where', field: 'tier', op: 'not-in' },
  ], []);
  expect(analyzeIndexQuery(inAndNotIn, empty)).toMatchObject({
    status: 'missing',
    index: { fields: [{ fieldPath: 'region', order: 'ASCENDING' }, { fieldPath: 'tier', order: 'ASCENDING' }] },
  });

  const containsAnyRange = captureIndexQuery('projects', false, [
    { kind: 'where', field: 'tags', op: 'array-contains-any' },
    { kind: 'where', field: 'score', op: '>=' },
  ], []);
  expect(analyzeIndexQuery(containsAnyRange, empty)).toMatchObject({
    status: 'missing',
    index: { fields: [{ fieldPath: 'tags', arrayConfig: 'CONTAINS' }, { fieldPath: 'score', order: 'ASCENDING' }] },
  });

  const eqNameDesc = captureIndexQuery('projects', false, [{ kind: 'where', field: 'status', op: '==' }], [{ field: '__name__', direction: 'desc' }]);
  expect(analyzeIndexQuery(eqNameDesc, empty)).toEqual({ status: 'covered', basis: 'automatic' });

  const flipped = captureIndexQuery('projects', false, [{ kind: 'where', field: 'status', op: '==' }], [{ field: 'createdAt', direction: 'asc' }], { limitToLast: true });
  expect(analyzeIndexQuery(flipped, empty)).toMatchObject({
    status: 'missing',
    index: { fields: [{ fieldPath: 'status', order: 'ASCENDING' }, { fieldPath: 'createdAt', order: 'DESCENDING' }] },
  });
});
test('aggregates require indexes covering sum and average fields', () => {
  const countOnly = captureIndexQuery('projects', false, [{ kind: 'where', field: 'status', op: '==' }], [], { aggregateFields: [] });
  expect(analyzeIndexQuery(countOnly, empty)).toEqual({ status: 'covered', basis: 'automatic' });

  const singleSum = captureIndexQuery('projects', false, [], [], { aggregateFields: ['amount'] });
  expect(analyzeIndexQuery(singleSum, empty)).toEqual({ status: 'covered', basis: 'automatic' });

  const eqSum = captureIndexQuery('projects', false, [{ kind: 'where', field: 'status', op: '==' }], [], { aggregateFields: ['amount'] });
  expect(analyzeIndexQuery(eqSum, empty)).toMatchObject({
    status: 'missing',
    index: { fields: [{ fieldPath: 'status', order: 'ASCENDING' }, { fieldPath: 'amount', order: 'ASCENDING' }] },
  });

  const multi = captureIndexQuery('projects', false, [], [], { aggregateFields: ['y', 'x'] });
  expect(analyzeIndexQuery(multi, empty)).toMatchObject({
    status: 'missing',
    index: { fields: [{ fieldPath: 'x', order: 'ASCENDING' }, { fieldPath: 'y', order: 'ASCENDING' }] },
  });
  // Cursor-free aggregates accept any composite order/direction covering x and y.
  const reversed = { collectionGroup: 'projects', queryScope: 'COLLECTION' as const, fields: [{ fieldPath: 'y', order: 'DESCENDING' as const }, { fieldPath: 'x', order: 'ASCENDING' as const }] };
  expect(analyzeIndexQuery(multi, { indexes: [reversed] })).toEqual({ status: 'covered', basis: 'configured' });
});
test('escaped dotted segments and oversized/unknown shapes are handled safely', () => {
  const literal = captureIndexQuery('projects', false, [{ kind: 'where', field: '`a.b`', fieldSegments: ['a.b'], op: '==' }], [{ field: 'c', direction: 'asc' }]);
  expect(analyzeIndexQuery(literal, empty)).toMatchObject({
    status: 'missing',
    index: { fields: [{ fieldPath: '`a.b`', order: 'ASCENDING' }, { fieldPath: 'c', order: 'ASCENDING' }] },
  });

  const tooMany = captureIndexQuery('projects', false, [{
    kind: 'or',
    filters: Array.from({ length: 31 }, (_, i) => ({ kind: 'where', field: `f${i}`, op: '==' })),
  }], []);
  expect(analyzeIndexQuery(tooMany, empty)).toMatchObject({ status: 'unavailable' });
  expect(analyzeIndexQuery(tooMany, empty)).not.toHaveProperty('index');

  const badOp = captureIndexQuery('projects', false, [{ kind: 'where', field: 'a', op: 'regex' }], []);
  expect(analyzeIndexQuery(badOp, empty)).toMatchObject({ status: 'unavailable' });
  expect(analyzeIndexQuery(badOp, empty)).not.toHaveProperty('index');
});
test('field overrides include inherited map and wildcard exemptions', () => {
  const captured = captureIndexQuery('projects', false, [{ kind: 'where', field: 'owner.name', op: '==' }], []);
  expect(analyzeIndexQuery(captured, { indexes: [], fieldOverrides: [{ collectionGroup: 'projects', fieldPath: 'owner', indexes: [] }] }).status).toBe('unavailable');
  expect(analyzeIndexQuery(captured, { indexes: [], fieldOverrides: [{ collectionGroup: 'projects', fieldPath: '*', indexes: [] }, { collectionGroup: 'projects', fieldPath: 'owner.name', indexes: [{ queryScope: 'COLLECTION', order: 'ASCENDING' }] }] }).status).toBe('covered');
});
test('collection group single-field indexes must be explicitly configured', () => {
  const captured = captureIndexQuery('projects', true, [], [{ field: 'createdAt', direction: 'desc' }]);
  expect(analyzeIndexQuery(captured, empty).status).toBe('unavailable');
  expect(analyzeIndexQuery(captured, { indexes: [], fieldOverrides: [{ collectionGroup: 'projects', fieldPath: 'createdAt', indexes: [{ queryScope: 'COLLECTION_GROUP', order: 'DESCENDING' }] }] }).status).toBe('covered');
});
test('array membership plus sorting requires an array index field', () => {
  const captured = captureIndexQuery('projects', false, [{ kind: 'where', field: 'tags', op: 'array-contains' }], [{ field: 'createdAt', direction: 'asc' }]);
  expect(analyzeIndexQuery(captured, empty)).toMatchObject({ status: 'missing', index: { fields: [{ fieldPath: 'tags', arrayConfig: 'CONTAINS' }, { fieldPath: 'createdAt', order: 'ASCENDING' }] } });
});
test('malformed index files cannot masquerade as empty configuration', () => {
  expect(() => readIndexConfig({ indexes: 'bad' })).toThrow();
  expect(() => readIndexConfig({ indexes: [], fieldOverrides: [{}] })).toThrow();
});

test('an exact one-character field override takes precedence over the wildcard', () => {
  const captured = captureIndexQuery('projects', false, [], [{ field: 'x', direction: 'asc' }]);
  expect(analyzeIndexQuery(captured, { indexes: [], fieldOverrides: [
    { collectionGroup: 'projects', fieldPath: '*', indexes: [] },
    { collectionGroup: 'projects', fieldPath: 'x', indexes: [{ queryScope: 'COLLECTION', order: 'ASCENDING' }] },
  ] }).status).toBe('covered');
});

test('array membership with equality can merge automatic indexes', () => {
  const captured = captureIndexQuery('projects', false, [{ kind: 'where', field: 'tags', op: 'array-contains' }, { kind: 'where', field: 'status', op: '==' }], []);
  expect(analyzeIndexQuery(captured, empty)).toEqual({ status: 'covered', basis: 'automatic' });
});
test('mixed index field modes are rejected rather than claimed as coverage', () => {
  expect(() => readIndexConfig({ indexes: [{ collectionGroup: 'projects', queryScope: 'COLLECTION', fields: [{ fieldPath: 'tags', order: 'ASCENDING', arrayConfig: 'CONTAINS' }] }] })).toThrow();
});
