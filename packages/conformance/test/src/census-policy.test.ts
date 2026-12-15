import { describe, expect, it } from 'bun:test';
import { censusGapProblems, censusIntegrityProblems, integrationTriggerProblems } from '../../src/census-policy.ts';
import type { ConformanceModel } from '../../src/conformance-model.ts';

describe('census policy', () => {
  it('fails closed when the live census contains a gap absent from the accepted ratchet', () => {
    const problems = censusGapProblems([{
      surface: 'app',
      runtime: { unmapped: ['newRuntimeExport'] },
      types: { unmapped: ['knownTypeGap', 'newTypeExport'] },
    } as ConformanceModel['census'][number]], {
      runtime: { app: ['newRuntimeExport'] },
      types: { app: ['knownTypeGap'] },
    });
    expect(problems).toEqual([
      'app runtime: newRuntimeExport',
      'app types: newTypeExport',
    ]);
  });

  it('reports stale and redundant dispositions as fatal model problems', () => {
    const problems = censusIntegrityProblems([{
      surface: 'app',
      runtime: {
        staleDispositions: ['removed'],
        redundantDispositions: ['nowMapped'],
        stalePrivateUpstream: ['removedPrivate'],
      },
    } as ConformanceModel['census'][number]]);
    expect(problems).toEqual([
      'app runtime: stale dispositions: removed',
      'app runtime: redundant dispositions: nowMapped',
      'app runtime: stale private classifications: removedPrivate',
    ]);
  });

  it('tolerates removed upstream dispositions and privates under unlocked SDK drift while keeping redundant dispositions fatal', () => {
    const problems = censusIntegrityProblems([{
      surface: 'crashlytics',
      runtime: {
        staleDispositions: ['unregisterLoggerInstrumentations'],
        redundantDispositions: ['nowMapped'],
        stalePrivateUpstream: ['_removedPrivate'],
      },
    } as ConformanceModel['census'][number]], { allowRemovedUpstreamInDrift: true });
    expect(problems).toEqual([
      'crashlytics runtime: redundant dispositions: nowMapped',
    ]);
  });

  it('fails closed on unmapped upstream integration triggers and denominator changes', () => {
    const baseline = {
      integrationTriggers: {
        'functions-rtdb': {
          upstream: 'firebase-functions/v2/database',
          integrated: ['onValueCreated'],
          deferred: ['onValueDeleted', 'onValueUpdated', 'onValueWritten'],
          denominator: 4,
        },
      },
    };
    const problems = integrationTriggerProblems([{
      surface: 'functions-rtdb',
      upstream: 'firebase-functions/v2/database',
      integrated: ['onValueCreated'],
      deferred: ['onValueDeleted', 'onValueUpdated'],
      unmapped: ['onValueMoved'],
      staleNonTriggerExports: [],
      staleDeferred: [],
      redundantDeferred: [],
      denominator: 3,
    }], baseline);
    expect(problems).toEqual([
      'functions-rtdb triggers: onValueMoved',
      'functions-rtdb triggers: denominator 4 -> 3',
      'functions-rtdb triggers: deferred changed (onValueDeleted, onValueUpdated, onValueWritten -> onValueDeleted, onValueUpdated)',
    ]);
  });
});
