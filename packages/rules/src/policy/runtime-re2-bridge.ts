// Synchronous save/restore tick bridge hosting the unmodified RE2 Thompson NFA
// engine at module scope so regex functions are initialized once per module and
// stay tree-shakeable when string regex methods are unused.
import { boundedRe2Runtime } from './runtime-re2.js';

export const boundedRe2Bridge = `let _re2St = null;
function tick(amount = 1) {
  if (_re2St === null) limit('Missing active evaluation budget');
  rtTick(_re2St, amount);
}
${boundedRe2Runtime}
function re2MatchesSt(st, subject, pattern) {
  const prev = _re2St;
  _re2St = st;
  try { return re2Matches(subject, pattern); }
  finally { _re2St = prev; }
}
function re2SplitSt(st, subject, pattern) {
  const prev = _re2St;
  _re2St = st;
  try { return re2Split(subject, pattern); }
  finally { _re2St = prev; }
}
function re2ReplaceSt(st, subject, pattern, replacement) {
  const prev = _re2St;
  _re2St = st;
  try { return re2Replace(subject, pattern, replacement); }
  finally { _re2St = prev; }
}
`;
