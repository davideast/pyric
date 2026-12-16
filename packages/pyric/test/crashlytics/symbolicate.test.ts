import { describe, expect, test } from 'bun:test';
import {
  decodeVlq,
  decodeVlqSegment,
  encodeVlq,
  encodeVlqSegment,
  extractInlineSourceMap,
  getCrashlyticsBroker,
  lookupDsymAddress,
  lookupProguardFrame,
  lookupSourceMapPosition,
  parseDsymMap,
  parseProguardMapping,
  parseSourceMap,
  symbolicateCrashlyticsReport,
  symbolicateCrashlyticsStack,
  type SourceMapV3,
} from '../../src/crashlytics/internal.js';
import { initializeSandbox } from '../../src/sandbox/index.js';

function encodeMappings(
  lines: ReadonlyArray<ReadonlyArray<readonly [number, number, number, number, number?]>>,
): string {
  let prevSource = 0;
  let prevOrigLine = 0;
  let prevOrigCol = 0;
  let prevName = 0;
  return lines
    .map((segments) => {
      let prevGenCol = 0;
      return segments
        .map((seg) => {
          const [genCol, sourceIdx, origLine, origCol, nameIdx] = seg;
          const deltas = [
            genCol - prevGenCol,
            sourceIdx - prevSource,
            origLine - prevOrigLine,
            origCol - prevOrigCol,
          ];
          prevGenCol = genCol;
          prevSource = sourceIdx;
          prevOrigLine = origLine;
          prevOrigCol = origCol;
          if (nameIdx !== undefined) {
            deltas.push(nameIdx - prevName);
            prevName = nameIdx;
          }
          return encodeVlqSegment(deltas);
        })
        .join(',');
    })
    .join(';');
}

describe('Crashlytics VLQ & Source Map v3 symbolication', () => {
  test('decodes and encodes Base64-VLQ values and rejects malformed input', () => {
    for (const num of [0, 1, -1, 15, -15, 16, -16, 1234, -98765]) {
      const encoded = encodeVlq(num);
      const decoded = decodeVlq(encoded, 0);
      expect(decoded).toEqual({ value: num, nextIndex: encoded.length });
    }
    const seg = encodeVlqSegment([4, 0, 12, 8, 1]);
    expect(decodeVlqSegment(seg)).toEqual([4, 0, 12, 8, 1]);

    // Invalid characters and truncated continuation sequences return null safely.
    expect(decodeVlq('!')).toBeNull();
    expect(decodeVlq('g')).toBeNull(); // continuation bit set with no following char
    expect(decodeVlqSegment('AAAA!')).toBeNull();
  });

  test('symbolicates minified V8 and JSC frames using Source Map v3, sourceRoot, and multi-bundle lookup', () => {
    const map: SourceMapV3 = {
      version: 3,
      file: 'app.min.js',
      sourceRoot: 'src/',
      sources: ['checkout/cart.ts', 'checkout/tax.ts'],
      names: ['computeTotal', 'applyTax'],
      // Line 1 (0-based 0): col 10 -> cart.ts line 42 (0-based 41), col 5 (0-based 4), computeTotal
      // Line 1 (0-based 0): col 80 -> tax.ts line 19 (0-based 18), col 9 (0-based 8), applyTax
      mappings: encodeMappings([
        [
          [10, 0, 41, 4, 0],
          [80, 1, 18, 8, 1],
        ],
      ]),
    };

    const parsed = parseSourceMap(map);
    expect(parsed).not.toBeNull();
    expect(lookupSourceMapPosition(parsed!, 1, 11)).toEqual({
      source: 'src/checkout/cart.ts',
      line: 42,
      column: 5,
      name: 'computeTotal',
    });

    const stack = [
      'TypeError: Cannot read properties of null',
      '    at n (https://localhost:5173/assets/app.min.js?t=17000:1:15)',
      '    at r (https://localhost:5173/assets/app.min.js?t=17000:1:84)',
      'o@https://localhost:5173/assets/app.min.js:1:11',
    ].join('\n');

    const result = symbolicateCrashlyticsStack(stack, {
      sourceMaps: {
        'app.min.js': JSON.stringify(map),
      },
    });

    expect(result).not.toBeNull();
    expect(result!.symbolicated).toBe(true);
    expect(result!.resolvedCount).toBe(3);
    expect(result!.totalFrames).toBe(3);
    expect(result!.warnings).toEqual([]);
    expect(result!.formattedStack).toBe(
      [
        'TypeError: Cannot read properties of null',
        '    at computeTotal (src/checkout/cart.ts:42:5)',
        '    at applyTax (src/checkout/tax.ts:19:9)',
        'at computeTotal (src/checkout/cart.ts:42:5)',
      ].join('\n'),
    );
  });

  test('supports inline base64 data-URL source maps and indexed sections while refusing network URLs', () => {
    const rawMap: SourceMapV3 = {
      version: 3,
      sources: ['entry.ts'],
      names: ['bootApp'],
      mappings: encodeMappings([[[5, 0, 9, 2, 0]]]),
    };
    const b64 = Buffer.from(JSON.stringify(rawMap), 'utf8').toString('base64');
    const inlineComment = `//# sourceMappingURL=data:application/json;charset=utf-8;base64,${b64}`;

    expect(extractInlineSourceMap(inlineComment)).toBe(JSON.stringify(rawMap));
    // External HTTP sourceMappingURL must never trigger fetches.
    expect(extractInlineSourceMap('//# sourceMappingURL=https://example.invalid/app.js.map')).toBeNull();

    const stackWithInline = [
      'Error: boot failed',
      '    at a (dist/bundle.js:1:8)',
      inlineComment,
    ].join('\n');

    const res = symbolicateCrashlyticsStack(stackWithInline);
    expect(res?.symbolicated).toBe(true);
    expect(res?.formattedStack).toBe(
      ['Error: boot failed', '    at bootApp (entry.ts:10:3)'].join('\n'),
    );

    const indexed = parseSourceMap({
      version: 3,
      sections: [
        { offset: { line: 0, column: 0 }, map: rawMap },
        {
          offset: { line: 10, column: 0 },
          map: {
            version: 3,
            sources: ['second.ts'],
            names: ['renderSecond'],
            mappings: encodeMappings([[[0, 0, 4, 0, 0]]]),
          },
        },
      ],
    });
    expect(indexed).not.toBeNull();
    expect(lookupSourceMapPosition(indexed!, 11, 1)).toEqual({
      source: 'second.ts',
      line: 5,
      column: 1,
      name: 'renderSecond',
    });
  });
});

describe('Crashlytics ProGuard & dSYM adapters', () => {
  test('deobfuscates ProGuard/R8 obfuscated JVM stack frames with line-range disambiguation', () => {
    const mappingTxt = [
      '# compiler: R8',
      'com.example.shop.CheckoutManager -> a.b.c:',
      '    int itemCount -> a',
      '    10:20:void validateCart(java.lang.String):42:52 -> a',
      '    21:35:void submitPayment(int):88:102 -> a',
    ].join('\n');

    const parsed = parseProguardMapping(mappingTxt);
    expect(parsed).not.toBeNull();
    expect(lookupProguardFrame(parsed!, 'a.b.c', 'a', 24)).toEqual({
      originalClass: 'com.example.shop.CheckoutManager',
      originalMethod: 'submitPayment',
      originalLine: 91,
      deobfuscated: true,
    });

    const stack = [
      'java.lang.IllegalStateException: payment failed',
      '\tat a.b.c.a(SourceFile:24)',
      '\tat a.b.c.a(Unknown Source:12)',
    ].join('\n');

    const res = symbolicateCrashlyticsStack(stack, { proguardMapping: mappingTxt });
    expect(res?.symbolicated).toBe(true);
    expect(res?.resolvedCount).toBe(2);
    expect(res?.formattedStack).toBe(
      [
        'java.lang.IllegalStateException: payment failed',
        '\tat com.example.shop.CheckoutManager.submitPayment(com.example.shop.CheckoutManager:91)',
        '\tat com.example.shop.CheckoutManager.validateCart(com.example.shop.CheckoutManager:44)',
      ].join('\n'),
    );
  });

  test('symbolicates Apple/Swift and Swift-client dSYM frames by address, range, and slide', () => {
    const dsymJson = JSON.stringify({
      binary: 'ShopApp',
      arch: 'arm64',
      slide: '0x1000',
      symbols: [
        {
          startAddress: '0x104a2b100',
          endAddress: '0x104a2b200',
          symbol: 'CheckoutVC.confirmTap()',
          file: 'CheckoutVC.swift',
          line: 84,
        },
        {
          startAddress: '0x104a2c000',
          size: '0x80',
          symbol: 'CartStore.recalculate()',
          file: 'CartStore.swift',
          line: 31,
        },
      ],
    });

    const parsed = parseDsymMap(dsymJson);
    expect(parsed).not.toBeNull();
    expect(lookupDsymAddress(parsed!, '0x104a2c140')?.symbol).toBe('CheckoutVC.confirmTap()');

    const textDsym = [
      '0x104a2b100 - 0x104a2b200 CheckoutVC.confirmTap() (CheckoutVC.swift:84)',
      '0x104a2c000 CartStore.recalculate() (CartStore.swift:31)',
    ].join('\n');

    const stack = [
      'FatalError: Invalid cart state',
      '{[0x104a2b120] ShopApp - (null):0}',
      '1   ShopApp   0x0000000104a2c000 0x104000000 + 10665984',
    ].join('\n');

    const res = symbolicateCrashlyticsStack(stack, { dsymMap: textDsym });
    expect(res?.symbolicated).toBe(true);
    expect(res?.resolvedCount).toBe(2);
    expect(res?.formattedStack).toBe(
      [
        'FatalError: Invalid cart state',
        'at CheckoutVC.confirmTap() (CheckoutVC.swift:84)',
        'at CartStore.recalculate() (CartStore.swift:31)',
      ].join('\n'),
    );
  });

  test('falls back gracefully on missing or malformed maps and integrates with CrashlyticsBroker', () => {
    const stack = 'Error: boom\n    at a (bundle.js:1:10)';
    expect(symbolicateCrashlyticsStack(null, { sourceMap: '{}' })).toBeNull();
    expect(symbolicateCrashlyticsStack('No stack trace available', { sourceMap: '{}' })).toBeNull();

    const malformed = symbolicateCrashlyticsStack(stack, {
      sourceMap: '{bad json',
      proguardMapping: 'not a valid mapping',
      dsymMap: 'not a valid dsym',
    });
    expect(malformed).not.toBeNull();
    expect(malformed!.symbolicated).toBe(false);
    expect(malformed!.resolvedCount).toBe(0);
    expect(malformed!.formattedStack).toBe(stack);
    expect(malformed!.warnings).toHaveLength(3);

    const sandbox = initializeSandbox();
    try {
      const broker = getCrashlyticsBroker(sandbox);
      const validMap: SourceMapV3 = {
        version: 3,
        sources: ['src/checkout.ts'],
        names: ['submitOrder'],
        mappings: encodeMappings([[[5, 0, 14, 2, 0]]]),
      };
      broker.setSymbolMaps('web-app', { sourceMap: JSON.stringify(validMap) });
      broker.recordError({
        appId: 'web-app',
        name: 'TypeError',
        message: 'order failed',
        stack: 'TypeError: order failed\n    at t (bundle.js:1:6)',
      });
      const state = broker.getState('web-app');
      expect(state.reports[0]?.stack).toBe('TypeError: order failed\n    at t (bundle.js:1:6)');
      expect(state.reports[0]?.symbolicatedStack?.symbolicated).toBe(true);
      expect(state.reports[0]?.symbolicatedStack?.formattedStack).toContain(
        'at submitOrder (src/checkout.ts:15:3)',
      );

      // Snapshot + restore preserves symbolicatedStack cleanly.
      const snap = broker.snapshot();
      const targetSandbox = initializeSandbox();
      try {
        const targetBroker = getCrashlyticsBroker(targetSandbox);
        targetBroker.restore(snap);
        expect(targetBroker.getState('web-app').reports[0]?.symbolicatedStack?.formattedStack).toContain(
          'src/checkout.ts:15:3',
        );
      } finally {
        targetSandbox.dispose();
      }

      const rawOnly = { ...state.reports[0]!, symbolicatedStack: undefined };
      expect(symbolicateCrashlyticsReport(rawOnly, { sourceMap: validMap }).symbolicatedStack?.resolvedCount).toBe(1);
    } finally {
      sandbox.dispose();
    }
  });
});
