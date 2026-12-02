/**
 * `@pyric/rules/internal/wrappers` — pure Firestore rules value wrapper classes
 * and host-integer helpers without `FirestoreParser` (`sideEffects`), `ohm-js`,
 * the rules linter, the module resolver, or `zod`.
 */
export { RulesValue, NO_OP, ValueRangeError } from '../simulator/wrappers/base.js';
export { Bytes } from '../simulator/wrappers/bytes.js';
export { Duration } from '../simulator/wrappers/duration.js';
export { RulesFloat } from '../simulator/wrappers/float.js';
export { LatLng } from '../simulator/wrappers/latlng.js';
export { Path } from '../simulator/wrappers/path.js';
export { Reference, referenceToResourceName } from '../simulator/wrappers/reference.js';
export { Timestamp } from '../simulator/wrappers/timestamp.js';
export { Vector } from '../simulator/wrappers/vector.js';
export { MapDiff, FirestoreSet } from '../simulator/mapdiff.js';
export { INT64_MAX, INT64_MIN, isHostIntNumber, isRulesInt, rulesFloatValue, rulesInt, rulesNumberAsDouble } from '../simulator/rules-int.js';
