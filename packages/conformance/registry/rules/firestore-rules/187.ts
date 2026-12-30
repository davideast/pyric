import { row } from './section.ts';

export default row({
  order: 280,
  featureKeys: [],
  behavior: "Hierarchical nested `match` composition. A child match resolves relative to its parent and grants only the exact nested document path. A recursive wildcard matches zero or more segments: followed by further segments, as in the collection-group shape `match /{path=**}/items/{id}`, its own rules govern every document in a collection with that id at any depth and nothing else, while a nested match inside that block (`match /{group=**}/groups/{groupId} { match /members/{memberId} { ... } }`) resolves at both the root and at depth; in the last position, as in `match /{document=**}`, a nested match resolves at any depth below it with the recursive wildcard bound to the longest prefix that lets it match",
  status: "conforms",
  evidence: "`oracle:rules-firestore-hierarchical-match-cascade` captures the exact nested child ALLOW plus parent, sibling, and over-deep DENY controls from the production Firestore Rules Test API, replayed verdict-for-verdict by `packages/pyric/test/rules/oracle-conformance.test.ts`. RECAPTURED, 2026-12-28 (14 ALLOW, 11 DENY; 25 verdicts in all): under `match /{path=**}/items/{id}`, get and list allow in `items/i1`, `users/u1/items/i1`, `a/b/c/d/items/i1`, `items/i1/items/i2`, and `items/items/items/i3`, and deny in a sibling collection, under an `items` document, and on the parent document. The trailing document wildcard binds the last segment. A match nested in `match /{group=**}/groups/{groupId}` (`match /members/{memberId}`) allows at both the root (`groups/g1/members/m1`) and at depth (`orgs/o1/groups/g1/members/m1`), while `orgs/o1/groups/g1` without the nested segment denies. A match nested in `match /{document=**}` allows at the root and at depth, and in `notes/n1/notes/n2` its document wildcard binds `n2`. `unit:rules/simulator/match-resolution.test.ts` pins the bindings for each placement, and `unit:firestore/collection-group-rules.test.ts` pins direct reads, collection-group queries, and query proof under the collection-group shape through the public SDK.",
  oracleObservations: ["rules-firestore-hierarchical-match-cascade"],
  conformanceTests: [
    "packages/pyric/test/rules/oracle-conformance.test.ts",
    "packages/rules/test/simulator/match-resolution.test.ts",
    "packages/pyric/test/firestore/collection-group-rules.test.ts",
  ],
  constructs: ["firestore.semantic.hierarchical-match-cascade"],
});
