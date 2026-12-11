import { row } from './section.ts';

export default row({
  order: 30,
  behavior: "Batch is tagged on construction, remains bound to the sandbox owner and identity that created it, and refuses references from a different Firestore instance",
  evidence: "`unit:firestore/sandbox-live-identity.test.ts` constructs a batch from sandbox A, verifies a reference from sandbox B is refused with `invalid-argument`, and proves the commit stays bound to A's construction-time identity.",
  risk: ["atomicity"],
  riskScore: 2,
  riskReasons: ["asserts transaction/batch atomicity"],
  automation: "unit-backed",
  conformanceTests: ["packages/pyric/test/firestore/sandbox-live-identity.test.ts"],
  exceptionReason: "sandbox ownership invariant — production has no cross-Sandbox owner seam",
});
