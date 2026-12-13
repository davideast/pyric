import { row } from './section.ts';

export default row({
  order: 480,
  featureKeys: ["toSet", "in", "hasAll", "hasAny", "removeAll"],
  behavior: "An int and a float in collections: exact numeric value under `==`/`!=` and List membership (`in`, `hasAll`, `hasAny`, `removeAll`), distinct elements under nested List/Map equality, one element in a Set, and distinct past 2^53 when unequal",
  status: "conforms",
  evidence: "`oracle:rules-firestore-mixed-number-collections` (captured 2026-11-04 as `c3-mixed-number-collections`, 17 cases) originally recorded `9007199254740993 == 9007199254740992.0` ALLOW and cross-type List membership DENY. RECAPTURED, 2026-12-13 (oracle-capture run 49149407316): 7 cases flipped in production -- `b0` (`9007199254740993 == 9007199254740992.0`) flipped ALLOW->DENY, `b7` (`!=`) flipped DENY->ALLOW, and `s2` (`1 in [1.0]`), `s4` (`[1].hasAll([1.0])`), `s5` (`[1.0].hasAny([1])`), `s6` (`[1, 2].removeAll([1.0]) == [2]`), and `b4` (`9007199254740992 in [9007199254740992.0]`) flipped DENY->ALLOW, while nested List/Map equality (`s1`, `s3`, `s7`, `b1`, `b3`) and unequal past-2^53 membership/removal/set cases (`b2`, `b5`, `b6`) remain DENY. `rulesValuesEqual`, `listElementsEqual`, and `setElementsEqual` in `rules/simulator/value-equality.ts` now compare top-level numbers by exact value while preserving nested `identical` equality for Lists/Maps, and `unit:rules/oracle-conformance.test.ts` replays all 17 verdicts with no pin (`unit:sandbox/rules-int-float-sets.test.ts`).",
  risk: ["rules-denial"],
  riskScore: 3,
  riskReasons: ["asserts that Set equality keeps an int and a float past 2^53 apart"],
  oracleObservations: ["rules-firestore-mixed-number-collections"],
  constructs: ["firestore.method.list.toSet"],
});
