import { describe, expect, test } from 'bun:test';
import { firstMismatch, normalizeTrace, type StoredObjectSnapshot, type Trace } from './compare.js';
import { formatFailureReport, replayCommandFor, type Verdict } from './differential.js';
import { generateSequence } from './generator.js';

function sampleObject(overrides: Partial<StoredObjectSnapshot> = {}): StoredObjectSnapshot {
  return {
    fullPath: 'public/a.txt',
    name: 'a.txt',
    size: 5,
    contentType: 'text/plain',
    cacheControl: null,
    contentDisposition: null,
    contentEncoding: 'identity',
    contentLanguage: null,
    customMetadata: null,
    md5Hash: 'abc==',
    bytesB64: 'aGVsbG8=',
    ...overrides,
  };
}

function emptyTrace(overrides: Partial<Trace> = {}): Trace {
  return {
    seed: 1,
    steps: [],
    clientObjects: [],
    adminObjects: [],
    bundleObjects: [],
    ...overrides,
  };
}

describe('Storage differential generator and trace comparison', () => {
  test('generateSequence is deterministic for a fixed seed and exercises core Storage ops', () => {
    const a = generateSequence(42, { minSteps: 30, maxSteps: 30 });
    const b = generateSequence(42, { minSteps: 30, maxSteps: 30 });
    expect(a).toEqual(b);
    expect(a.steps.length).toBe(30);

    const seenOps = new Set<string>();
    for (let seed = 1; seed <= 40; seed++) {
      for (const step of generateSequence(seed).steps) {
        seenOps.add(step.op);
      }
    }
    for (const requiredOp of [
      'uploadBytes',
      'uploadString',
      'getMetadata',
      'updateMetadata',
      'getBytes',
      'getDownloadURL',
      'list',
      'listAll',
      'deleteObject',
      'signIn',
      'signOut',
      'rules',
    ]) {
      expect(seenOps.has(requiredOp), `missing op ${requiredOp}`).toBe(true);
    }
  });

  test('compares sorted object trees and flags bundle round-trip divergence', () => {
    const objA = sampleObject({ fullPath: 'public/a.txt', name: 'a.txt' });
    const objB = sampleObject({ fullPath: 'public/b.txt', name: 'b.txt' });

    const sandbox = normalizeTrace(emptyTrace({
      clientObjects: [objB, objA],
      adminObjects: [objA, objB],
      bundleObjects: [objB, objA],
    }));
    const hosted = normalizeTrace(emptyTrace({
      clientObjects: [objA, objB],
      adminObjects: [objB, objA],
      bundleObjects: [objA, objB],
    }));
    expect(firstMismatch({ sandbox, hosted })).toBeNull();

    const badBundle = normalizeTrace(emptyTrace({
      adminObjects: [objA],
      bundleObjects: [],
    }));
    expect(firstMismatch({ sandbox: badBundle })?.where).toBe('bundleRoundTrip.sandbox');
  });

  test('formats copy-pastable seed replay diagnostics on mismatch', () => {
    const seq = generateSequence(91, { minSteps: 4, maxSteps: 4 });
    const verdict: Verdict = {
      sequence: seq,
      mismatch: { where: 'steps[1]', kind: 'step uploadBytes', stepIndex: 1, values: { sandbox: 'a', hosted: 'b' } },
      tolerated: [],
    };
    const report = formatFailureReport(verdict, verdict, 30);
    expect(report).toContain('seed 91: steps[1]');
    expect(report).toContain(replayCommandFor(91, 30));
    expect(report).toContain('storage-differential/differential.ts --start=91 --count=1 --steps=30');
  });
});
