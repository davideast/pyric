import { describe, expect, it } from 'bun:test';
import { extractSdkUsage } from '../../../src/assurance-surface/code/usage-index.js';
import { coverageMatrixPass } from '../../../src/assurance-surface/passes/coverage-matrix.js';
import { rtdbIndexPass } from '../../../src/assurance-surface/passes/rtdb-indexes.js';
import { checkRtdbIndexes } from '../../../src/assurance-surface/passes/rtdb-rules-check.js';
import { planProbes } from '../../../src/assurance-surface/probes/plan.js';
import { projectRuleSurface } from '../../../src/assurance-surface/rules/rule-surface.js';
import { renderResourcePattern } from '../../../src/sandbox/internal/resource-pattern.js';

const DENY_ALL_RTDB = {
  rules: {
    '.read': false,
    '.write': false,
    items: { $id: { '.read': 'auth != null' } },
  },
};

describe('coverageMatrixPass RTDB /.info/* exemption (#3511)', () => {
  it('exempts RTDB listeners under .info/* including dynamic .info/$key while still flagging uncovered reads', () => {
    const usage = extractSdkUsage({
      root: '/app',
      files: {
        'src/clock.ts': `
          import {
            getDatabase,
            onChildAdded,
            onChildChanged,
            onChildMoved,
            onChildRemoved,
            onValue,
            ref,
          } from 'firebase/database';

          export function attach(key: string) {
            const db = getDatabase();
            onValue(ref(db, '.info/serverTimeOffset'), () => {});
            onValue(ref(db, '.info/connected'), () => {});
            onValue(ref(db, '.info'), () => {});
            onValue(ref(db, '.info/connected'), () => {}, { onlyOnce: true });
            onValue(ref(db, \`.info/\${key}\`), () => {});
            onChildAdded(ref(db, '.info'), () => {});
            onChildChanged(ref(db, '.info'), () => {});
            onChildRemoved(ref(db, '.info'), () => {});
            onChildMoved(ref(db, '.info'), () => {});
            onValue(ref(db, 'items/a'), () => {});
            onValue(ref(db, 'secret/a'), () => {});
          }
        `,
      },
    });

    const surface = projectRuleSurface({ rtdb: DENY_ALL_RTDB });
    const uncovered = coverageMatrixPass(usage, surface).filter(
      (diag) => diag.code === 'uncovered-client-operation',
    );
    expect(uncovered.map((diag) => renderResourcePattern(diag.resource!))).toEqual(['secret/a']);
  });

  it('does not exempt one-shot get() or writes under .info/* or sibling .info2/* paths', () => {
    const usage = extractSdkUsage({
      root: '/app',
      files: {
        'src/invalid.ts': `
          import { get, getDatabase, onValue, ref, set } from 'firebase/database';

          export async function run() {
            const db = getDatabase();
            await get(ref(db, '.info/connected'));
            await set(ref(db, '.info/connected'), false);
            onValue(ref(db, '.info2/x'), () => {});
          }
        `,
      },
    });

    const surface = projectRuleSurface({ rtdb: DENY_ALL_RTDB });
    const uncovered = coverageMatrixPass(usage, surface).filter(
      (diag) => diag.code === 'uncovered-client-operation',
    );
    expect(
      uncovered.map((diag) => `${renderResourcePattern(diag.resource!)}:${diag.message.includes("'set'") ? 'set' : 'get'}`),
    ).toEqual(['.info/connected:get', '.info/connected:set', '.info2/x:get']);
  });

  it('does not count .info/* listeners as exercising an orphaned security rule or require .indexOn under .info', () => {
    const usage = extractSdkUsage({
      root: '/app',
      files: {
        'src/presence.ts': `
          import { getDatabase, onValue, orderByValue, query, ref } from 'firebase/database';

          export function watch() {
            const db = getDatabase();
            onValue(query(ref(db, '.info'), orderByValue()), () => {});
          }
        `,
      },
    });

    const openRoot = { rules: { '.read': 'auth != null' } };
    const diagnostics = coverageMatrixPass(usage, { rtdb: openRoot });
    expect(diagnostics.some((diag) => diag.code === 'orphaned-security-rule')).toBe(true);

    const indexReqs = rtdbIndexPass(usage).requirements;
    expect(indexReqs).toEqual([]);
    expect(
      checkRtdbIndexes(DENY_ALL_RTDB, [
        {
          resourceId: '(default)',
          pattern: { service: 'rtdb', resourceId: '(default)', segments: [{ kind: 'lit', text: '.info' }] },
          path: '.info',
          indexOn: ['.value'],
          sources: ['src/presence.ts:6'],
        },
      ]),
    ).toEqual([]);
  });

  it('skips .info/* writes during assurance probe planning instead of emitting failing engine-error probes', () => {
    const usage = extractSdkUsage({
      root: '/app',
      files: {
        'src/write-info.ts': `
          import { getDatabase, ref, set } from 'firebase/database';

          export async function badWrite() {
            const db = getDatabase();
            await set(ref(db, '.info/connected'), false);
          }
        `,
      },
    });

    const probes = planProbes({
      sites: usage.operations,
      bindings: [],
      conditions: [],
      owner: { role: 'owner', uid: 'alice', email: 'alice@example.com', displayName: 'Alice', emailVerified: true, token: {} },
      peer: { role: 'peer', uid: 'bob', email: 'bob@example.com', displayName: 'Bob', emailVerified: true, token: {} },
    });
    expect(probes).toEqual([]);
  });
});
