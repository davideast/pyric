import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { buildRuleExpression, compileRtdbRules } from '../../../src/rtdb/compiled-rules.js';
import { defineRtdbRules } from '../../../src/rtdb/constraints/document.js';
import { parseRtdbExpressionTree } from '../../../src/rtdb/grammar/expression-tree.js';
import { lintExpression } from '../../../src/rtdb/grammar/linter.js';
import { parseExpression } from '../../../src/rtdb/grammar/RtdbExprParser.js';
import { DataSnapshot, evaluateRtdbExpression, type EvalContext } from '../../../src/rtdb/grammar/simulator.js';
import { validateExpression } from '../../../src/rtdb/grammar/validator.js';

const baseCtx: EvalContext = {
  auth: { uid: 'u1', token: { true: 'yes', null: 42 } },
  data: new DataSnapshot({ count: 12 }),
  newData: new DataSnapshot(']'),
  root: new DataSnapshot({}),
  now: 1_700_000_000_000,
  pathVariableBindings: { $true: 'ok', $uid: 'u1' },
};

describe('RTDB recursive-descent AST parser parity', () => {
  test('rejects trailing, leading, and doubled commas in arrays and call arguments', () => {
    for (const invalid of [
      "newData.hasChildren(['a',])",
      "newData.hasChildren([,])",
      "newData.hasChildren(['a',,'b'])",
      "data.hasChild('a',)",
      "data.hasChild(,'a')",
      "newData.val().replace('a',,'b')",
    ]) {
      expect(parseExpression(invalid).valid, invalid).toBe(false);
    }
  });

  test('matches regex character classes with leading ] and ^], escapes, and rejects empty //', () => {
    expect(parseExpression('newData.val().matches(//)').valid).toBe(false);
    expect(parseExpression('newData.val().matches(/[]/)').valid).toBe(true);
    expect(parseExpression('newData.val().matches(/[^]/)').valid).toBe(true);
    expect(parseExpression('newData.val().matches(/^[]]$/)').valid).toBe(true);
    expect(parseExpression('newData.val().matches(/^[^]]$/)').valid).toBe(true);
    expect(parseExpression('newData.val().matches(/^[]a]$/)').valid).toBe(true);
    expect(parseExpression('newData.val().matches(/^[a\\/b]$/)').valid).toBe(true);
    expect(evaluateRtdbExpression('newData.val().matches(/^[]]$/)', baseCtx)).toBe(true);
    expect(evaluateRtdbExpression('newData.val().matches(/^[^]]$/)', baseCtx)).toBe(false);
    expect(parseExpression('newData.val().matches(/[a\nb]/)').valid).toBe(false);
  });

  test('distinguishes division from regex literals via syntactic position', () => {
    expect(evaluateRtdbExpression("data.child('count').val() / 2 / 3 == 2", baseCtx)).toBe(true);
    expect(parseExpression('1 / /a/').valid).toBe(true);
    expect(validateExpression('1 / /a/', 'read')[0]?.code).toBe('INVALID_OPERAND');
  });

  test('honors keyword boundaries and allows keyword names after dot', () => {
    for (const name of ['trueFoo', 'false1', 'null$', '$true']) {
      const parsed = parseExpression(`${name} == 'ok'`);
      expect(parsed.valid, name).toBe(true);
      expect(parsed.referencedIdentifiers).toEqual([name]);
    }
    expect(evaluateRtdbExpression("$true == 'ok'", baseCtx)).toBe(true);
    expect(evaluateRtdbExpression("auth.token.true == 'yes'", baseCtx)).toBe(true);
    expect(evaluateRtdbExpression('auth.token.null == 42', baseCtx)).toBe(true);
    expect(parseExpression('data.false()').valid).toBe(true);
  });

  test('matches number literal boundaries and rejects whitespace after $', () => {
    expect(parseExpression('.5 == 0.5').valid).toBe(false);
    expect(parseExpression('1. == 1').valid).toBe(false);
    expect(parseExpression('1.foo == 1').valid).toBe(true);
    expect(parseExpression('1.25E+2 == 125').valid).toBe(true);
    expect(evaluateRtdbExpression('1.25E+2 == 125', baseCtx)).toBe(true);
    expect(parseExpression('$ uid == auth.uid').valid).toBe(false);
    expect(parseExpression("data . child ( 'count' ) . val ( ) == 12").valid).toBe(true);
  });

  test('handles a 2,000-term non-logical binary chain without overflowing the stack', () => {
    const sum = `${Array.from({ length: 2000 }, () => '1').join(' + ')} == 2000`;
    expect(parseExpression(sum).valid).toBe(true);
    expect(validateExpression(sum, 'read')).toEqual([]);
    expect(evaluateRtdbExpression(sum, baseCtx)).toBe(true);
    expect(lintExpression(sum, 'read').map((w) => w.code)).toEqual(['HARDCODED_TRUE']);
    expect(parseRtdbExpressionTree(sum).ok).toBe(true);
  });

  test('lint: false omits expression warnings while preserving parse and validation errors', () => {
    const hardcoded = buildRuleExpression('true', 'read', [], { lint: false });
    expect(hardcoded.parsed.valid).toBe(true);
    expect(hardcoded.parsed.warnings).toEqual([]);

    const dataInWrite = buildRuleExpression('data.exists()', 'write', [], { lint: false });
    expect(dataInWrite.parsed.valid).toBe(true);
    expect(dataInWrite.parsed.warnings).toEqual([]);

    const invalid = buildRuleExpression('newData.exists()', 'read', [], { lint: false });
    expect(invalid.parsed.valid).toBe(false);
    expect(invalid.parsed.errors.map((e) => e.code)).toEqual(['NEWDATA_IN_READ']);

    const compiled = compileRtdbRules(
      { rules: { items: { $id: { '.read': 'true', '.write': 'data.exists()' } } } },
      { lint: false },
    );
    const leaf = compiled.children[0]!.children[0]!;
    expect(leaf.read?.parsed.warnings).toEqual([]);
    expect(leaf.write?.parsed.warnings).toEqual([]);
  });

  test('defineRtdbRules().toJSON() serializes without initializing the expression engine', () => {
    const engineUrl = pathToFileURL(resolve(import.meta.dir, '../../../src/rtdb/expression-engine.ts')).href;
    const docUrl = pathToFileURL(resolve(import.meta.dir, '../../../src/rtdb/constraints/document.ts')).href;
    const probe = Bun.spawnSync(
      [
        process.execPath,
        '--eval',
        `
          import { z } from 'zod';
          import { isRtdbExpressionEngineInitialized } from ${JSON.stringify(engineUrl)};
          import { defineRtdbRules } from ${JSON.stringify(docUrl)};
          const doc = defineRtdbRules({
            paths: {
              '/items/$id': {
                read: 'auth != null',
                write: 'auth.uid == $id',
                schema: z.object({ title: z.string() }),
                indexOn: ['title'],
              },
            },
          });
          const json = doc.toJSON();
          const afterJson = isRtdbExpressionEngineInitialized();
          doc.compile();
          const afterCompile = isRtdbExpressionEngineInitialized();
          console.log(JSON.stringify({ afterJson, afterCompile, json }));
        `,
      ],
      {
        cwd: resolve(import.meta.dir, '../../../../..'),
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    expect(probe.exitCode).toBe(0);
    const parsed = JSON.parse(probe.stdout.toString().trim()) as {
      afterJson: boolean;
      afterCompile: boolean;
      json: { rules: Record<string, unknown> };
    };
    expect(parsed.afterJson).toBe(false);
    expect(parsed.afterCompile).toBe(true);
    expect(parsed.json).toEqual({
      rules: {
        items: {
          '.indexOn': ['title'],
          $id: {
            '.read': 'auth != null',
            '.write': 'auth.uid == $id',
            '.validate': "newData.hasChildren() && newData.hasChild('title')",
            title: { '.validate': 'newData.isString()' },
          },
        },
      },
    });
  });

  test('defineRtdbRules().toJSON() still refuses duplicate paths, conflicting indexOn, and invalid rule text', () => {
    const dup = defineRtdbRules({
      paths: { '/a': { read: 'true' }, '/a/': { write: 'false' } },
    }) as unknown as { toJSON(): unknown };
    expect(() => dup.toJSON()).toThrow(/Duplicate ruleset path/);

    const conflict = defineRtdbRules({
      paths: {
        '/items': { read: 'true', indexOn: ['a'] },
        '/items/$id': { write: 'true', indexOn: ['b'] },
      },
    }) as unknown as { toJSON(): unknown };
    expect(() => conflict.toJSON()).toThrow(/Conflicting indexOn/);

    const badSchema = defineRtdbRules({
      paths: { '/items/$id': { schema: z.object({ tags: z.array(z.string()) }) } },
    }) as unknown as { toJSON(): unknown };
    expect(() => badSchema.toJSON()).toThrow();
  });
});
