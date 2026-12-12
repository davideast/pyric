import { row } from './section.ts';

export default row({
  order: 30,
  automation: "oracle-backed",
  behavior: "`{ mergeFields: [...] }` writes only the listed dot-separated string and `FieldPath` paths into the existing doc (FS-B6), validating entry types and dot-path syntax and rejecting missing masked fields synchronously with `invalid-argument` across `setDoc`/batch/transaction on in-page and served planes (literal dots/backticks in `FieldPath` survive the wire; plain-string backticks are not escape syntax), ignoring unmasked input keys, preserving other stored fields, and creating `{}` on `{ mergeFields: [] }` when absent (FW-5, #1367)",
  evidence: "`unit:sandbox-target.test.ts`, `unit:admin-compat/field-path-merge.test.ts`, `unit:upstream-write-aggregate-probes.test.ts`, `unit:merge-and-pending-timestamps.test.ts`, `unit:firestore-merge-and-pending-timestamps.test.ts`, `oracle:firestore-setdoc-mergefields-dotted-and-fieldpath`",
  oracleObservations: ["firestore-setdoc-mergefields-dotted-and-fieldpath"],
  conformanceTests: ["packages/pyric/test/firestore/sandbox-target.test.ts", "packages/pyric/test/sandbox/firestore/admin-compat/field-path-merge.test.ts", "packages/pyric/test/firestore/upstream-write-aggregate-probes.test.ts", "packages/pyric/test/firestore/merge-and-pending-timestamps.test.ts", "packages/cli/test/serve/worker/firestore-merge-and-pending-timestamps.test.ts", "packages/pyric/test/firestore/oracle-captures/firestore-setdoc.test.ts", "packages/cli/test/serve/worker/oracle-captures/firestore-setdoc.test.ts"],
});
