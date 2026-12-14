import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCrashlyticsBroker } from 'pyric/crashlytics/internal';
import { initializeSandbox } from 'pyric/sandbox';
import { saveSandboxSnapshot } from '../../src/bridge/server/in-process.js';
import { parseArgs } from '../../src/cli/parse-args.js';
import { runSurfaceMethod } from '../../src/cli/surface-method-runner.js';

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pyric-crash-export-'));
  tempDirs.push(dir);
  const sandbox = initializeSandbox();
  try {
    const broker = getCrashlyticsBroker(sandbox);
    broker.log({ appId: 'app-export', message: 'booted', timestampMs: 1000 });
    broker.recordError({
      appId: 'app-export',
      name: 'TypeError',
      message: 'cannot read token',
      fatal: true,
      sdkPlatform: 'web',
      timestampMs: 2000,
    });
    broker.recordError({
      appId: 'app-export',
      name: 'RangeError',
      message: 'non-fatal warning',
      fatal: false,
      sdkPlatform: 'ios',
      timestampMs: 2500,
    });
    saveSandboxSnapshot(sandbox, dir);
  } finally {
    sandbox.dispose();
  }
  return dir;
}

function captureStream(): { readonly write: (text: string) => void; readonly text: () => string } {
  const chunks: string[] = [];
  return {
    write(text: string) {
      chunks.push(text);
    },
    text() {
      return chunks.join('');
    },
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('CLI pyric crashlytics export --out and stdout ergonomics', () => {
  it('writes clean JSON directly to stdout by default and with --out -', async () => {
    const cwd = makeTempProject();
    const out1 = captureStream();
    const err1 = captureStream();
    const code1 = await runSurfaceMethod(
      'crashlytics.export',
      parseArgs(['--in-process']),
      { cwd, stdout: out1, stderr: err1, discover: async () => [] },
    );
    expect(code1).toBe(0);
    const parsed1 = JSON.parse(out1.text()) as {
      schemaVersion: number;
      kind: string;
      scope: string;
      app: { appId: string; reports: unknown[]; logs: unknown[] };
    };
    expect(parsed1.schemaVersion).toBe(1);
    expect(parsed1.kind).toBe('pyric.crashlytics.export');
    expect(parsed1.scope).toBe('app');
    expect(parsed1.app.appId).toBe('app-export');
    expect(parsed1.app.reports).toHaveLength(2);
    expect(parsed1.app.logs).toHaveLength(1);

    const out2 = captureStream();
    const err2 = captureStream();
    const code2 = await runSurfaceMethod(
      'crashlytics.export',
      parseArgs(['--in-process', '--out', '-', '--fatalOnly']),
      { cwd, stdout: out2, stderr: err2, discover: async () => [] },
    );
    expect(code2).toBe(0);
    const parsed2 = JSON.parse(out2.text()) as { app: { reports: Array<{ fatal: boolean }> } };
    expect(parsed2.app.reports).toHaveLength(1);
    expect(parsed2.app.reports[0]?.fatal).toBe(true);
  });

  it('writes versioned JSON atomically to --out <path> creating parent dirs and supports --reportId', async () => {
    const cwd = makeTempProject();
    const out = captureStream();
    const err = captureStream();
    const relTarget = join('exports', 'nested', 'crash.json');
    const code = await runSurfaceMethod(
      'crashlytics.export',
      parseArgs(['--in-process', '--out', relTarget, '--json']),
      { cwd, stdout: out, stderr: err, discover: async () => [] },
    );
    expect(code).toBe(0);
    const meta = JSON.parse(out.text()) as { ok: boolean; out: string; bytes: number };
    expect(meta.ok).toBe(true);
    expect(meta.out).toBe(relTarget);
    expect(meta.bytes).toBeGreaterThan(50);

    const written = JSON.parse(readFileSync(join(cwd, relTarget), 'utf8')) as {
      schemaVersion: number;
      app: { reports: Array<{ reportId: string }> };
    };
    expect(written.schemaVersion).toBe(1);
    const targetReportId = written.app.reports[0]!.reportId;

    const singleOut = captureStream();
    const singleErr = captureStream();
    const singlePath = join('exports', 'single.json');
    const singleCode = await runSurfaceMethod(
      'crashlytics.export',
      parseArgs(['--in-process', '--reportId', targetReportId, '--out', singlePath]),
      { cwd, stdout: singleOut, stderr: singleErr, discover: async () => [] },
    );
    expect(singleCode).toBe(0);
    expect(singleOut.text()).toContain(singlePath);
    const singlePayload = JSON.parse(readFileSync(join(cwd, singlePath), 'utf8')) as {
      scope: string;
      report: { reportId: string };
    };
    expect(singlePayload.scope).toBe('report');
    expect(singlePayload.report.reportId).toBe(targetReportId);
  });

  it('rejects bare --out and directory paths cleanly', async () => {
    const cwd = makeTempProject();
    const out1 = captureStream();
    const err1 = captureStream();
    const code1 = await runSurfaceMethod(
      'crashlytics.export',
      parseArgs(['--in-process', '--out']),
      { cwd, stdout: out1, stderr: err1, discover: async () => [] },
    );
    expect(code1).toBe(1);
    expect(err1.text()).toContain('--out needs a file path');

    const out2 = captureStream();
    const err2 = captureStream();
    const code2 = await runSurfaceMethod(
      'crashlytics.export',
      parseArgs(['--in-process', '--out', cwd]),
      { cwd, stdout: out2, stderr: err2, discover: async () => [] },
    );
    expect(code2).toBe(2);
    expect(err2.text()).toContain('is a directory');
  });
});
