import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeVlqSegment, getCrashlyticsBroker } from 'pyric/crashlytics/internal';
import { getFirestore } from 'pyric/firestore';
import { initializeSandbox } from 'pyric/sandbox';
import { createSurfaceContext, renderSurface } from '../../../src/bridge/surface/index.js';
import { parseArgs } from '../../../src/cli/parse-args.js';
import { runSurfaceMethod } from '../../../src/cli/surface-method-runner.js';
import { handleMessage, type HostCtx, type PortLike } from '../../../src/serve/worker/host.js';
import { registerCrashlyticsSymbolMaps } from '../../../src/serve/worker/host-crashlytics.js';
import type { InboundMessage, OutboundMessage } from '../../../src/serve/worker/protocol.js';

function makeSingleLineMap(
  source: string,
  name: string,
  genCol: number,
  origLine1: number,
  origCol1: number,
): string {
  return JSON.stringify({
    version: 3,
    sources: [source],
    names: [name],
    mappings: encodeVlqSegment([genCol, 0, origLine1 - 1, origCol1 - 1, 0]),
  });
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Crashlytics symbolication across host worker, CLI inspect, and manage_crashlytics', () => {
  it('symbolicates via crashlytics.inspect, CLI --sourceMap-file, and manage_crashlytics', async () => {
    const sandbox = initializeSandbox();
    const projectDir = mkdtempSync(join(tmpdir(), 'pyric-sym-surface-'));
    tempDirs.push(projectDir);
    try {
      const ctx = createSurfaceContext(sandbox, projectDir);
      const surface = renderSurface(undefined);
      const crashlyticsTool = surface.tools.find((t) => t.name === 'crashlytics')!;
      const broker = getCrashlyticsBroker(sandbox);
      const appId = '1:100:web:sym01';
      broker.recordError({
        appId,
        name: 'TypeError',
        message: 'minified crash',
        stack: 'TypeError: minified crash\n    at e (dist/app.min.js:1:11)',
      });

      const sourceMapJson = makeSingleLineMap('src/pages/Checkout.tsx', 'submitOrder', 10, 48, 7);

      const inspected = await crashlyticsTool.execute(
        { method: 'inspect', args: { appId, sourceMap: sourceMapJson } },
        ctx,
      );
      expect(inspected.ok).toBe(true);
      expect(inspected.summary).toContain('1 symbolicated');
      const report = (
        inspected.data as {
          reports: Array<{
            stack: string;
            symbolicatedStack?: { symbolicated: boolean; formattedStack: string; resolvedCount: number };
          }>;
        }
      ).reports[0]!;
      expect(report.stack).toContain('dist/app.min.js:1:11');
      expect(report.symbolicatedStack?.symbolicated).toBe(true);
      expect(report.symbolicatedStack?.resolvedCount).toBe(1);
      expect(report.symbolicatedStack?.formattedStack).toContain(
        'at submitOrder (src/pages/Checkout.tsx:48:7)',
      );

      // Search query also matches symbolicated original file / function names.
      const queried = await crashlyticsTool.execute(
        { method: 'inspect', args: { appId, sourceMap: sourceMapJson, query: 'Checkout.tsx' } },
        ctx,
      );
      expect((queried.data as { reports: unknown[] }).reports).toHaveLength(1);

      // manage_crashlytics inspect supports ProGuard maps cleanly.
      const proguardMapping = [
        'com.example.CartActivity -> a.b:',
        '    10:20:void onCheckout():65:75 -> c',
      ].join('\n');
      broker.recordError({
        appId: '1:100:android:sym02',
        name: 'IllegalStateException',
        message: 'android boom',
        sdkPlatform: 'android',
        stack: 'IllegalStateException: android boom\n    at a.b.c(SourceFile:14)',
      });
      const discSurface = renderSurface('discriminator');
      const manageTool = discSurface.tools.find((t) => t.name === 'manage_crashlytics')!;
      const mcpAndroid = await manageTool.execute(
        { action: 'inspect', appId: '1:100:android:sym02', proguardMapping },
        ctx,
      );
      expect(mcpAndroid.ok).toBe(true);
      const androidReport = (
        mcpAndroid.data as {
          reports: Array<{ symbolicatedStack?: { formattedStack: string } }>;
        }
      ).reports[0]!;
      expect(androidReport.symbolicatedStack?.formattedStack).toContain(
        'at com.example.CartActivity.onCheckout(com.example.CartActivity:69)',
      );

      // CLI surface runner `--sourceMap-file` + `--in-process` reads a local `.map` file.
      const mapPath = join(projectDir, 'app.min.js.map');
      writeFileSync(mapPath, sourceMapJson, 'utf8');
      const stdoutLines: string[] = [];
      const stderrLines: string[] = [];
      const code = await runSurfaceMethod(
        'crashlytics.inspect',
        parseArgs([
          'crashlytics',
          'inspect',
          '--in-process',
          '--json',
          '--sourceMap-file',
          mapPath,
        ]),
        {
          cwd: projectDir,
          stdout: { write: (s) => stdoutLines.push(s) },
          stderr: { write: (s) => stderrLines.push(s) },
          discover: async () => [],
        },
      );
      expect(code).toBe(0);
      const cliJson = JSON.parse(stdoutLines.join('')) as { ok: boolean; data: { appId: string | null } };
      expect(cliJson.ok).toBe(true);
    } finally {
      sandbox.dispose();
    }
  });

  it('forwards symbol maps and applies registered maps in host-crashlytics worker ops', async () => {
    const sandbox = initializeSandbox();
    try {
      const hostCtx: HostCtx = {
        db: getFirestore(sandbox),
        sandbox,
        subs: new Map(),
        instanceId: 'test-instance',
        flushPersistence: async () => {},
      };
      const replies: OutboundMessage[] = [];
      const port: PortLike = {
        postMessage: (m) => replies.push(m),
      };
      const sourceMap = makeSingleLineMap('src/worker-entry.ts', 'handlePayment', 4, 27, 9);
      registerCrashlyticsSymbolMaps(hostCtx, 'worker-app', { sourceMap });

      await handleMessage(hostCtx, port, {
        t: 'op',
        id: 'rec-1',
        method: 'crashlytics.recordError',
        appId: 'worker-app',
        name: 'Error',
        message: 'worker fail',
        stack: 'Error: worker fail\n    at t (bundle.js:1:5)',
      } as InboundMessage);

      await handleMessage(hostCtx, port, {
        t: 'op',
        id: 'get-1',
        method: 'crashlytics.getState',
        appId: 'worker-app',
      } as InboundMessage);

      const getRes = replies.find((r) => r.t === 'res' && r.id === 'get-1');
      expect(getRes?.t === 'res' && getRes.ok).toBe(true);
      if (getRes?.t === 'res' && getRes.ok) {
        const state = getRes.value as {
          reports: Array<{ symbolicatedStack?: { formattedStack: string } }>;
        };
        expect(state.reports[0]?.symbolicatedStack?.formattedStack).toContain(
          'at handlePayment (src/worker-entry.ts:27:9)',
        );
      }

      // Per-call dSYM override on getState symbolicates iOS frames without mutating stored raw stack.
      await handleMessage(hostCtx, port, {
        t: 'op',
        id: 'rec-ios',
        method: 'crashlytics.recordError',
        appId: 'ios-app',
        name: 'NSException',
        message: 'nil unwrap',
        sdkPlatform: 'ios',
        stack: '{[0x104a2b100] MyApp - (null):0}',
      } as InboundMessage);

      const dsymMap = JSON.stringify({
        binary: 'MyApp',
        symbols: [
          {
            address: '0x104a2b100',
            symbol: 'CheckoutView.pay()',
            file: 'CheckoutView.swift',
            line: 77,
          },
        ],
      });
      await handleMessage(hostCtx, port, {
        t: 'op',
        id: 'get-ios',
        method: 'crashlytics.getState',
        appId: 'ios-app',
        dsymMap,
      } as InboundMessage);

      const iosRes = replies.find((r) => r.t === 'res' && r.id === 'get-ios');
      expect(iosRes?.t === 'res' && iosRes.ok).toBe(true);
      if (iosRes?.t === 'res' && iosRes.ok) {
        const state = iosRes.value as {
          reports: Array<{ stack: string; symbolicatedStack?: { formattedStack: string } }>;
        };
        expect(state.reports[0]?.stack).toBe('{[0x104a2b100] MyApp - (null):0}');
        expect(state.reports[0]?.symbolicatedStack?.formattedStack).toContain(
          'at CheckoutView.pay() (CheckoutView.swift:77)',
        );
      }
    } finally {
      sandbox.dispose();
    }
  });
});
