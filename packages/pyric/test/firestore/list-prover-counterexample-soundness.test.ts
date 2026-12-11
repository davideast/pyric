import { describe, expect, test } from 'bun:test';
import { bytes, firestoreRules, latlng, reference, timestamp } from 'pyric/rules';
import { initializeSandbox } from 'pyric/sandbox';
import {
  Bytes,
  GeoPoint,
  Timestamp,
  and,
  collection,
  collectionGroup,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  or,
  query,
  setDoc,
  where,
} from 'pyric/firestore';
import { seedDocuments, setRules } from 'pyric/sandbox/firestore';

describe('Firestore list-query prover counterexample-universe soundness', () => {
  test('SD:FS-LIST-PROVER standing check: lookup-budget counterexamples never allow getDocs when single-doc getDoc/simulate denies', async () => {
    const lookups = (count: number, offset = 0) =>
      Array.from(
        { length: count },
        (_, i) => `exists(/databases/$(database)/documents/configs/k${offset + i})`,
      ).join(' || ');

    const sb = initializeSandbox();
    seedDocuments(sb, {
      'items/poison': {
        flag: true,
        mode: 'B',
        cfgId: 'cfg-1',
        visibility: 'public',
        k0: 'a0',
        k1: 'a1',
        k2: 'a2',
        k3: 'a3',
        k4: 'a4',
        k5: 'a5',
        k6: 'a6',
        k7: 'a7',
        k8: 'a8',
        k9: 'a9',
        k10: 'a10',
      },
      'items/clean': {
        flag: false,
        visibility: 'public',
      },
      'orgs/o1/entries/e1': {
        flag: true,
        visibility: 'public',
      },
    });
    const db = getFirestore(sb.withAuth({ uid: 'u1', token: {} }));

    const poisonResource = {
      flag: true,
      mode: 'B',
      cfgId: 'cfg-1',
      visibility: 'public',
      k0: 'a0',
      k1: 'a1',
      k2: 'a2',
      k3: 'a3',
      k4: 'a4',
      k5: 'a5',
      k6: 'a6',
      k7: 'a7',
      k8: 'a8',
      k9: 'a9',
      k10: 'a10',
    };

    const budgetBypassCorpus: Array<{
      name: string;
      rules: string;
      counterexamplePath: string;
      counterexampleResource: Record<string, unknown>;
      runList: () => Promise<unknown>;
    }> = [
      {
        name: 'unconstrained resource.data membership guard in || branch',
        rules: `
          rules_version = '2';
          service cloud.firestore {
            match /databases/{database}/documents {
              match /items/{id} {
                allow get, list: if ('flag' in resource.data && (${lookups(11)})) || request.auth != null;
              }
            }
          }
        `,
        counterexamplePath: 'items/poison',
        counterexampleResource: poisonResource,
        runList: () => getDocs(collection(db, 'items')),
      },
      {
        name: 'negated resource.data membership guard short-circuiting ||',
        rules: `
          rules_version = '2';
          service cloud.firestore {
            match /databases/{database}/documents {
              match /items/{id} {
                allow get, list: if ((!('flag' in resource.data)) || (${lookups(11)})) && false || request.auth != null;
              }
            }
          }
        `,
        counterexamplePath: 'items/poison',
        counterexampleResource: poisonResource,
        runList: () => getDocs(collection(db, 'items')),
      },
      {
        name: 'preceding allow rule guarded by resource.data.get()',
        rules: `
          rules_version = '2';
          service cloud.firestore {
            match /databases/{database}/documents {
              match /items/{id} {
                allow get, list: if resource.data.get('flag', false) == true && (${lookups(11)});
                allow get, list: if request.auth != null;
              }
            }
          }
        `,
        counterexamplePath: 'items/poison',
        counterexampleResource: poisonResource,
        runList: () => getDocs(collection(db, 'items')),
      },
      {
        name: 'split lookup budget across preceding allow rule (6) and || branch (5)',
        rules: `
          rules_version = '2';
          service cloud.firestore {
            match /databases/{database}/documents {
              match /items/{id} {
                allow get, list: if ('flag' in resource.data && (${lookups(6, 0)})) && false;
                allow get, list: if (resource.data.get('flag', false) == true && (${lookups(5, 6)})) || request.auth != null;
              }
            }
          }
        `,
        counterexamplePath: 'items/poison',
        counterexampleResource: poisonResource,
        runList: () => getDocs(collection(db, 'items')),
      },
      {
        name: 'ternary condition reading unconstrained resource.data field',
        rules: `
          rules_version = '2';
          service cloud.firestore {
            match /databases/{database}/documents {
              match /items/{id} {
                allow get, list: if (resource.data.flag ? (${lookups(11)}) : false) || request.auth != null;
              }
            }
          }
        `,
        counterexamplePath: 'items/poison',
        counterexampleResource: poisonResource,
        runList: () => getDocs(collection(db, 'items')),
      },
      {
        name: 'dynamic lookup path segments reading unconstrained resource.data fields',
        rules: `
          rules_version = '2';
          service cloud.firestore {
            match /databases/{database}/documents {
              match /items/{id} {
                allow get, list: if (${Array.from(
                  { length: 11 },
                  (_, i) => `exists(/databases/$(database)/documents/configs/$(resource.data.k${i}))`,
                ).join(' || ')}) || request.auth != null;
              }
            }
          }
        `,
        counterexamplePath: 'items/poison',
        counterexampleResource: poisonResource,
        runList: () => getDocs(collection(db, 'items')),
      },
      {
        name: 'collection helper-wrapped candidate id guard',
        rules: `
          rules_version = '2';
          service cloud.firestore {
            match /databases/{database}/documents {
              function isPoison(docId) {
                return docId == 'poison' && (${lookups(11)});
              }
              match /items/{id} {
                allow get, list: if isPoison(id) || request.auth != null;
              }
            }
          }
        `,
        counterexamplePath: 'items/poison',
        counterexampleResource: poisonResource,
        runList: () => getDocs(collection(db, 'items')),
      },
      {
        name: 'collectionGroup helper-wrapped candidate id guard',
        rules: `
          rules_version = '2';
          service cloud.firestore {
            match /databases/{database}/documents {
              function specialEntry(docId) {
                return docId == 'e1' && (${lookups(11)});
              }
              match /{path=**}/entries/{id} {
                allow get, list: if specialEntry(id) || request.auth != null;
              }
            }
          }
        `,
        counterexamplePath: 'orgs/o1/entries/e1',
        counterexampleResource: { flag: true, visibility: 'public' },
        runList: () => getDocs(collectionGroup(db, 'entries')),
      },
      {
        name: 'collectionGroup combined path and resource guard',
        rules: `
          rules_version = '2';
          service cloud.firestore {
            match /databases/{database}/documents {
              match /{path=**}/entries/{id} {
                allow get, list: if (id == 'e1' && 'flag' in resource.data && (${lookups(11)})) || request.auth != null;
              }
            }
          }
        `,
        counterexamplePath: 'orgs/o1/entries/e1',
        counterexampleResource: { flag: true, visibility: 'public' },
        runList: () => getDocs(collectionGroup(db, 'entries')),
      },
      {
        name: 'collectionGroup inner OrBudgetStep preserved across multi-value in queryResidual',
        rules: `
          rules_version = '2';
          service cloud.firestore {
            match /databases/{database}/documents {
              match /{path=**}/entries/{id} {
                allow get, list: if (resource.data.visibility == 'public' || resource.data.visibility == 'shared')
                  && ((id == 'e1' && (${lookups(11)})) || request.auth != null);
              }
            }
          }
        `,
        counterexamplePath: 'orgs/o1/entries/e1',
        counterexampleResource: { flag: true, visibility: 'public' },
        runList: () =>
          getDocs(query(collectionGroup(db, 'entries'), where('visibility', 'in', ['public', 'shared']))),
      },
      {
        name: 'multi-variant in query where second variant reaches 11-lookup branch',
        rules: `
          rules_version = '2';
          service cloud.firestore {
            match /databases/{database}/documents {
              match /items/{id} {
                allow get, list: if resource.data.visibility == 'draft'
                  || (resource.data.visibility == 'public' && 'flag' in resource.data && (${lookups(11)}))
                  || resource.data.visibility == 'public';
              }
            }
          }
        `,
        counterexamplePath: 'items/poison',
        counterexampleResource: poisonResource,
        simListPath: 'items',
        simListWhere: [{ field: 'visibility', op: 'in' as const, value: ['draft', 'public'] }],
        runList: () =>
          getDocs(query(collection(db, 'items'), where('visibility', 'in', ['draft', 'public']))),
      },
      {
        name: 'call-by-value unused helper parameter in unprovable branch',
        rules: `
          rules_version = '2';
          service cloud.firestore {
            match /databases/{database}/documents {
              function checkUnusedArg(sideEffect, flag) {
                return flag == true;
              }
              match /items/{id} {
                allow get, list: if checkUnusedArg((${lookups(11)}), resource.data.flag) || request.auth != null;
              }
            }
          }
        `,
        counterexamplePath: 'items/poison',
        counterexampleResource: poisonResource,
        simListPath: 'items',
        runList: () => getDocs(collection(db, 'items')),
      },
      {
        name: 'call-by-value unused helper parameter in queryResidual',
        rules: `
          rules_version = '2';
          service cloud.firestore {
            match /databases/{database}/documents {
              function checkStatusArg(sideEffect, vis) {
                return vis == 'draft' || vis == 'public';
              }
              match /items/{id} {
                allow get, list: if checkStatusArg((${lookups(11)}), resource.data.visibility);
              }
            }
          }
        `,
        counterexamplePath: 'items/poison',
        counterexampleResource: poisonResource,
        simListPath: 'items',
        simListWhere: [{ field: 'visibility', op: 'in' as const, value: ['draft', 'public'] }],
        runList: () =>
          getDocs(query(collection(db, 'items'), where('visibility', 'in', ['draft', 'public']))),
      },
      {
        name: 'unused helper let binding in queryResidual',
        rules: `
          rules_version = '2';
          service cloud.firestore {
            match /databases/{database}/documents {
              function checkStatusLet(vis) {
                let sideEffect = (${lookups(11)});
                return vis == 'draft' || vis == 'public';
              }
              match /items/{id} {
                allow get, list: if checkStatusLet(resource.data.visibility);
              }
            }
          }
        `,
        counterexamplePath: 'items/poison',
        counterexampleResource: poisonResource,
        simListPath: 'items',
        simListWhere: [{ field: 'visibility', op: 'in' as const, value: ['draft', 'public'] }],
        runList: () =>
          getDocs(query(collection(db, 'items'), where('visibility', 'in', ['draft', 'public']))),
      },
      {
        name: 'frontier overflow past 64 incomparable ternary sets never drops smaller disjoint frontier',
        rules: `
          rules_version = '2';
          service cloud.firestore {
            match /databases/{database}/documents {
              match /items/{id} {
                allow get, list: if (
                  (
                    resource.data.get('mode', 'A') == 'A'
                      ? (
                          exists(/databases/$(database)/documents/shared/s1)
                          || exists(/databases/$(database)/documents/shared/s2)
                          || (${Array.from(
                            { length: 6 },
                            (_, i) =>
                              `(('b${i}' in resource.data) ? exists(/databases/$(database)/documents/p/a${i}) : exists(/databases/$(database)/documents/p/b${i}))`,
                          ).join(' || ')})
                        )
                      : (${Array.from(
                          { length: 7 },
                          (_, i) => `exists(/databases/$(database)/documents/z/z${i})`,
                        ).join(' || ')})
                  )
                  || exists(/databases/$(database)/documents/shared/s1)
                  || exists(/databases/$(database)/documents/shared/s2)
                  || exists(/databases/$(database)/documents/extra/e1)
                  || exists(/databases/$(database)/documents/extra/e2)
                ) && false || request.auth != null;
              }
            }
          }
        `,
        counterexamplePath: 'items/poison',
        counterexampleResource: poisonResource,
        simListPath: 'items',
        runList: () => getDocs(collection(db, 'items')),
      },
    ];

    for (const scenario of budgetBypassCorpus) {
      setRules(sb, scenario.rules);
      const ruleset = firestoreRules(scenario.rules);
      const sim = ruleset.simulate([
        {
          description: scenario.name,
          expectation: 'DENY',
          method: 'get',
          path: scenario.counterexamplePath,
          auth: { uid: 'u1' },
          resource: scenario.counterexampleResource,
        },
      ]);
      expect(sim.cases[0]?.decision).toBe('DENY');
      expect(sim.cases[0]?.resourceLimit?.kind).toBe('document-lookups');
      if ('simListPath' in scenario && scenario.simListPath) {
        const listSim = ruleset.simulate([
          {
            description: `${scenario.name} (list simulate)`,
            expectation: 'DENY',
            method: 'list',
            path: scenario.simListPath,
            auth: { uid: 'u1' },
            ...(scenario.simListWhere ? { query: { where: scenario.simListWhere } } : {}),
          },
        ]);
        expect(listSim.cases[0]?.decision).toBe('DENY');
        expect(listSim.cases[0]?.resourceLimit?.kind).toBe('document-lookups');
        expect(listSim.cases[0]?.queryProof?.verdict).toBe('UNPROVABLE');
      } else if (scenario.counterexamplePath.startsWith('items/')) {
        const listSim = ruleset.simulate([
          {
            description: `${scenario.name} (unconstrained list simulate)`,
            expectation: 'DENY',
            method: 'list',
            path: 'items',
            auth: { uid: 'u1' },
          },
        ]);
        expect(listSim.cases[0]?.decision).toBe('DENY');
        expect(listSim.cases[0]?.resourceLimit?.kind).toBe('document-lookups');
        expect(listSim.cases[0]?.queryProof?.verdict).toBe('UNPROVABLE');
      }
      await expect(getDoc(doc(db, scenario.counterexamplePath))).rejects.toMatchObject({
        code: 'permission-denied',
      });
      await expect(scenario.runList()).rejects.toMatchObject({
        code: 'permission-denied',
      });
    }

    // Positive controls:
    // 1) Query-pinned flag == false excludes poison doc and genuinely short-circuits 11 lookups.
    setRules(
      sb,
      `
        rules_version = '2';
        service cloud.firestore {
          match /databases/{database}/documents {
            match /items/{id} {
              allow get, list: if (resource.data.flag == true && (${lookups(11)})) || request.auth != null;
            }
          }
        }
      `,
    );
    const pinnedSnap = await getDocs(query(collection(db, 'items'), where('flag', '==', false)));
    expect(pinnedSnap.docs.map((d) => d.id)).toEqual(['clean']);

    // 2) Mutually exclusive 6-vs-6 ternary arms stay within 10 lookups on both getDoc and getDocs.
    const sixA = Array.from(
      { length: 6 },
      (_, i) => `exists(/databases/$(database)/documents/configs/a${i})`,
    ).join(' || ');
    const sixB = Array.from(
      { length: 6 },
      (_, i) => `exists(/databases/$(database)/documents/configs/b${i})`,
    ).join(' || ');
    const ternarySixRules = `
      rules_version = '2';
      service cloud.firestore {
        match /databases/{database}/documents {
          match /items/{id} {
            allow get, list: if ('flag' in resource.data ? (${sixA}) : (${sixB})) || request.auth != null;
          }
        }
      }
    `;
    setRules(sb, ternarySixRules);
    expect((await getDoc(doc(db, 'items/poison'))).exists()).toBe(true);
    expect((await getDoc(doc(db, 'items/clean'))).exists()).toBe(true);
    const ternarySnap = await getDocs(collection(db, 'items'));
    expect(ternarySnap.docs.map((d) => d.id).sort()).toEqual(['clean', 'poison']);
    expect(
      firestoreRules(ternarySixRules).simulate([
        { description: '6-vs-6 list simulate', expectation: 'ALLOW', method: 'list', path: 'items', auth: { uid: 'u1' } },
      ]).cases[0]?.decision,
    ).toBe('ALLOW');

    // 3) 18-level chained lets across two helpers (9 lets + 1 param = 10 vars per function)
    // stay O(k) in both expression budget and canonical key size on getDoc, getDocs, and simulate().
    const chainedLetsA = Array.from(
      { length: 9 },
      (_, i) => (i === 0 ? 'let s1 = v + v;' : `let s${i + 1} = s${i} + s${i};`),
    ).join('\n');
    const chainedLetsB = Array.from(
      { length: 9 },
      (_, i) => (i === 0 ? 'let t1 = u + u;' : `let t${i + 1} = t${i} + t${i};`),
    ).join('\n');
    const chainedLetRules = `
      rules_version = '2';
      service cloud.firestore {
        match /databases/{database}/documents {
          function chainB(u) {
            ${chainedLetsB}
            return exists(/databases/$(database)/documents/configs/$(t9));
          }
          function chain(v) {
            ${chainedLetsA}
            return chainB(s9);
          }
          match /items/{id} {
            allow get, list: if chain(resource.data.get('v', 'a')) || request.auth != null;
          }
        }
      }
    `;
    setRules(sb, chainedLetRules);
    expect((await getDoc(doc(db, 'items/poison'))).exists()).toBe(true);
    const chainedSnap = await getDocs(collection(db, 'items'));
    expect(chainedSnap.docs.map((d) => d.id).sort()).toEqual(['clean', 'poison']);
    expect(
      firestoreRules(chainedLetRules).simulate([
        { description: 'chained lets list simulate', expectation: 'ALLOW', method: 'list', path: 'items', auth: { uid: 'u1' } },
      ]).cases[0]?.decision,
    ).toBe('ALLOW');

    // 4) Repeated helper calls with identical dynamic lookup argument share one lookup cache slot (1 lookup + 10 cache hits).
    const elevenSameHelperClauses = Array.from(
      { length: 11 },
      (_, i) => `(hasCfg(resource.data.get('cfgId', 'default')) && resource.data.get('f${i}', false) == true)`,
    ).join(' || ');
    const cachedHelperRules = `
      rules_version = '2';
      service cloud.firestore {
        match /databases/{database}/documents {
          function hasCfg(cfgId) {
            return exists(/databases/$(database)/documents/configs/$(cfgId));
          }
          match /items/{id} {
            allow get, list: if ${elevenSameHelperClauses};
            allow get, list: if request.auth != null;
          }
        }
      }
    `;
    setRules(sb, cachedHelperRules);
    expect((await getDoc(doc(db, 'items/poison'))).exists()).toBe(true);
    const cachedHelperSnap = await getDocs(collection(db, 'items'));
    expect(cachedHelperSnap.docs.map((d) => d.id).sort()).toEqual(['clean', 'poison']);
    expect(
      firestoreRules(cachedHelperRules).simulate([
        { description: 'repeated identical helper arg shares cache slot', expectation: 'ALLOW', method: 'list', path: 'items', auth: { uid: 'u1' } },
      ]).cases[0]?.decision,
    ).toBe('ALLOW');
  });

});
