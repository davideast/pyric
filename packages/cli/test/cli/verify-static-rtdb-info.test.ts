import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../../src/cli/parse-args.js';
import { runVerifyStatic } from '../../src/cli/verify-static.js';
import { deriveAssurance } from '../../src/assurance/derive.js';

const CLI_BIN = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));

function bufferIo() {
  let out = '';
  let err = '';
  return {
    stdout: {
      write(chunk: string): void {
        out += chunk;
      },
    },
    stderr: {
      write(chunk: string): void {
        err += chunk;
      },
    },
    getOut: () => out,
    getErr: () => err,
  };
}

function writeReproProject(dir: string, extraSource = ''): void {
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(
    join(dir, 'firebase.json'),
    JSON.stringify({ database: { rules: 'database.rules.json' } }, null, 2),
    'utf8',
  );
  writeFileSync(
    join(dir, 'database.rules.json'),
    JSON.stringify(
      {
        rules: {
          '.read': false,
          '.write': false,
          items: { $id: { '.read': 'auth != null' } },
        },
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(
    join(dir, 'src', 'clock.ts'),
    `import { initializeApp } from 'firebase/app';
import { getDatabase, onValue, ref } from 'firebase/database';

const db = getDatabase(
  initializeApp({
    projectId: 'demo-app',
    databaseURL: 'https://demo-app-default-rtdb.firebaseio.com',
  }),
);

onValue(ref(db, '.info/serverTimeOffset'), (snapshot) => console.log('offset', snapshot.val()));
onValue(ref(db, '.info/connected'), (snapshot) => console.log('connected', snapshot.val()));
onValue(ref(db, 'items/a'), (snapshot) => console.log('item', snapshot.val()));
${extraSource}
`,
    'utf8',
  );
}

describe('pyric verify --static --service rtdb with /.info/* listeners (#3511)', () => {
  it('exits 0 and emits no uncovered-client-operation for .info listeners under root .read: false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pyric-verify-static-rtdb-info-'));
    try {
      writeReproProject(dir);
      const io = bufferIo();
      const code = await runVerifyStatic(parseArgs(['verify', '--static', '--service', 'rtdb', '--json']), {
        cwd: dir,
        stdout: io.stdout,
        stderr: io.stderr,
      });
      expect(io.getErr()).toBe('');
      expect(code).toBe(0);
      const report = JSON.parse(io.getOut()) as {
        ok: boolean;
        diagnostics: Array<{ code: string; message: string }>;
      };
      expect(report.ok).toBe(true);
      expect(report.diagnostics.filter((d) => d.code === 'uncovered-client-operation')).toEqual([]);

      const proc = spawnSync(process.execPath, [CLI_BIN, 'verify', '--static', '--service', 'rtdb', '--json'], {
        cwd: dir,
        encoding: 'utf8',
      });
      expect(proc.status).toBe(0);
      expect(proc.stderr).toBe('');
      const cliReport = JSON.parse(proc.stdout) as { ok: boolean; diagnostics: Array<{ code: string }> };
      expect(cliReport.ok).toBe(true);
      expect(cliReport.diagnostics.filter((d) => d.code === 'uncovered-client-operation')).toEqual([]);

      const derived = await deriveAssurance({ root: dir });
      expect(derived.diagnostics.filter((d) => d.code === 'uncovered-client-operation')).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('exits 1 when an unconditionally denied read is present alongside .info listeners', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pyric-verify-static-rtdb-info-'));
    try {
      writeReproProject(
        dir,
        `onValue(ref(db, 'private/secret'), (snapshot) => console.log('secret', snapshot.val()));`,
      );
      const io = bufferIo();
      const code = await runVerifyStatic(parseArgs(['verify', '--static', '--service', 'rtdb', '--json']), {
        cwd: dir,
        stdout: io.stdout,
        stderr: io.stderr,
      });
      expect(io.getErr()).toBe('');
      expect(code).toBe(1);
      const report = JSON.parse(io.getOut()) as {
        ok: boolean;
        diagnostics: Array<{ code: string; message: string }>;
      };
      expect(report.ok).toBe(false);
      const uncovered = report.diagnostics.filter((d) => d.code === 'uncovered-client-operation');
      expect(uncovered).toHaveLength(1);
      expect(uncovered[0]!.message).toContain('private/secret');

      const proc = spawnSync(process.execPath, [CLI_BIN, 'verify', '--static', '--service', 'rtdb', '--json'], {
        cwd: dir,
        encoding: 'utf8',
      });
      expect(proc.status).toBe(1);
      expect(proc.stderr).toBe('');
      const cliReport = JSON.parse(proc.stdout) as { ok: boolean; diagnostics: Array<{ code: string; message: string }> };
      expect(cliReport.ok).toBe(false);
      expect(cliReport.diagnostics.filter((d) => d.code === 'uncovered-client-operation')).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
