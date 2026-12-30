import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  compileBoundedModule,
  instantiateStandaloneModule,
  interpretModule,
  provePolicy,
} from '@pyric/rules/experimental/policy';

const STEP_SOURCE = `use extension bounded;
export function step(s) { return {'x': s.x + 0.5, 'share': s.x / s.parts}; }`;

describe('policy division warnings', () => {
  test('warns on ambiguous whole-number division without changing runtime truncation', () => {
    const compiled = compileBoundedModule(STEP_SOURCE);
    assert.equal(compiled.warnings.length, 1);
    assert.equal(compiled.warnings[0].code, 'AMBIGUOUS_DIVISION');
    assert.deepEqual(compiled.warnings[0].span, { line: 2, col: 64, location: '2:64' });

    const standalone = instantiateStandaloneModule(compiled.moduleSource);
    const interpreted = interpretModule(STEP_SOURCE);
    const shares = [];
    for (let x = 6, i = 0; i < 4; i++) {
      const rs = standalone.step({ x, parts: 4 });
      const ri = interpreted.step({ x, parts: 4 });
      assert.deepEqual(rs, ri);
      shares.push(rs.share);
      x = rs.x;
    }
    assert.deepEqual(shares, [1, 1.625, 1, 1.875]);

    const proof = provePolicy(STEP_SOURCE, { fuzz: { enabled: false } });
    assert.equal(proof.ok, true);
    assert.equal(proof.staticCheck.warnings?.length, 1);
    assert.equal(proof.staticCheck.warnings?.[0]?.code, 'AMBIGUOUS_DIVISION');
  });

  test('silences AMBIGUOUS_DIVISION with float(), float literals, and int()', () => {
    for (const expr of ['float(s.x) / s.parts', 's.x / 4.0', '(s.x + 0.0) / s.parts', 'int(s.x) / s.parts']) {
      const src = `use extension bounded;\nexport function f(s) { return ${expr}; }`;
      const compiled = compileBoundedModule(src);
      assert.deepEqual(compiled.warnings, []);
    }
  });
});
