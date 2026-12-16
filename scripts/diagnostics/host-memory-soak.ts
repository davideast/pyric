/**
 * Long-Running Node Host Memory Soak & Certification Harness (#690, #1056)
 *
 * Drives a real `pyric sandbox --hosted` instance with a sustained workload:
 *  - Firestore writes and active listeners
 *  - Storage chunked uploads and downloads near the 8 MiB cap (6 MiB)
 *  - Auth user churn and custom claim assignment
 *  - Client WebSocket connections churning (connect -> ping -> disconnect)
 *
 * Samples RSS and heap via `GET /__pyric/diagnostics`, computes the second-half
 * plateau and Theil-Sen slope, and enforces fail-closed memory ceilings
 * (non-zero exit code + structured JSON verdict).
 *
 * Usage:
 *   node --experimental-strip-types scripts/diagnostics/host-memory-soak.ts [--duration <minutes>] [--interval <seconds>] [--report <path>]
 *   node --experimental-strip-types scripts/diagnostics/host-memory-soak.ts --check-report <path>
 */
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SOAK_CEILINGS,
  evaluateSoakVerdict,
  extractSamplesFromReport,
  summarizeAndEvaluateSoak,
} from './soak-verdict.ts';
import type {
  SoakCeilings,
  SoakReport,
  SoakSample,
  SoakVerdict,
} from './soak-verdict.ts';

export {
  DEFAULT_SOAK_CEILINGS,
  evaluateSoakVerdict,
  extractSamplesFromReport,
  summarizeAndEvaluateSoak,
};
export type {
  SoakCeilings,
  SoakReport,
  SoakSample,
  SoakVerdict,
};

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../..');
const cliDir = join(repoRoot, 'packages/cli');
const cliPath = join(cliDir, 'dist/cli/index.js');

export interface SoakRunOptions {
  durationMinutes?: number;
  sampleIntervalSeconds?: number;
  reportPath?: string;
  ceilings?: Partial<SoakCeilings>;
}

export interface ParsedCliArgs {
  durationMinutes: number;
  intervalSeconds: number;
  reportPath: string | undefined;
  checkReportPath: string | undefined;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let durationMinutes = 30;
  let intervalSeconds = 15;
  let reportPath: string | undefined;
  let checkReportPath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--duration' || arg === '--duration-mins') {
      const value = argv[++i];
      durationMinutes = Number(value);
      if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) {
        throw new Error(`Invalid ${arg} value: ${value ?? '<missing>'}`);
      }
    } else if (arg === '--interval') {
      const value = argv[++i];
      intervalSeconds = Number(value);
      if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
        throw new Error(`Invalid --interval value: ${value ?? '<missing>'}`);
      }
    } else if (arg === '--report') {
      const value = argv[++i];
      if (!value) throw new Error('Missing value for --report');
      reportPath = value;
    } else if (arg === '--check-report') {
      const value = argv[++i];
      if (!value) throw new Error('Missing value for --check-report');
      checkReportPath = value;
    }
  }
  return { durationMinutes, intervalSeconds, reportPath, checkReportPath };
}

function buildWorkloadScript(): string {
  return `
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { getAuth } from 'firebase-admin/auth';
import { createServer } from 'node:http';

initializeApp();
const db = getFirestore();
const bucket = getStorage().bucket();
const auth = getAuth();

let running = true;
process.on('SIGTERM', () => { running = false; });

const unsub = db.collection('soak').doc('listener-target').onSnapshot(() => {});
globalThis.stats = { writes: 0, storageMb: 0, authOps: 0 };

async function writeLoop() {
  let docIdx = 0;
  while (running) {
    try {
      await db.collection('soak').doc(\`doc-\${docIdx % 50}\`).set({
        iteration: docIdx,
        timestamp: Date.now(),
        data: 'payload-chunk-sample-data-string-padding-'.repeat(8),
      });
      globalThis.stats.writes++;
      docIdx++;
    } catch {}
    await new Promise(r => setTimeout(r, 60));
  }
}

async function storageLoop() {
  const sizeBytes = 6 * 1024 * 1024;
  const buffer = Buffer.alloc(sizeBytes, 0x42);
  let fileIdx = 0;
  while (running) {
    try {
      const fileName = \`soak-blob-\${fileIdx % 5}.bin\`;
      await bucket.file(fileName).save(buffer);
      await bucket.file(fileName).download();
      globalThis.stats.storageMb += (sizeBytes * 2) / (1024 * 1024);
      fileIdx++;
    } catch {}
    await new Promise(r => setTimeout(r, 2000));
  }
}

async function authLoop() {
  let uIdx = 0;
  while (running) {
    try {
      const email = \`soak-user-\${uIdx % 20}@example.com\`;
      try {
        const existing = await auth.getUserByEmail(email);
        await auth.deleteUser(existing.uid);
      } catch {}
      const user = await auth.createUser({ email, password: 'Password123!' });
      await auth.setCustomUserClaims(user.uid, { role: 'soak-tester', ts: Date.now() });
      globalThis.stats.authOps += 2;
      uIdx++;
    } catch {}
    await new Promise(r => setTimeout(r, 1000));
  }
}

const statsServer = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(globalThis.stats));
});
statsServer.listen(0, '127.0.0.1', () => {
  const port = statsServer.address().port;
  console.log(\`WORKLOAD_STATS_PORT:\${port}\`);
});

void writeLoop();
void storageLoop();
void authLoop();
`;
}

export async function runMemorySoak(options: SoakRunOptions = {}): Promise<SoakReport> {
  const durationSeconds = (options.durationMinutes ?? 30) * 60;
  const sampleIntervalSeconds = options.sampleIntervalSeconds ?? 10;

  console.log('=== Node Host Memory Soak Harness (#690, #1056) ===');
  console.log(`Duration: ${durationSeconds / 60} minutes | Sample Interval: ${sampleIntervalSeconds}s`);

  const projectDir = realpathSync(mkdtempSync(join(tmpdir(), 'pyric-soak-run-')));
  const nm = join(projectDir, 'node_modules');
  mkdirSync(join(nm, '@pyric'), { recursive: true });
  symlinkSync(join(repoRoot, 'packages/pyric-admin'), join(nm, 'pyric-admin'));
  symlinkSync(join(repoRoot, 'packages/pyric'), join(nm, 'pyric'));
  symlinkSync(cliDir, join(nm, '@pyric', 'cli'));

  const rootNm = join(repoRoot, 'node_modules');
  if (existsSync(join(rootNm, 'firebase-admin'))) {
    symlinkSync(join(rootNm, 'firebase-admin'), join(nm, 'firebase-admin'));
  }
  if (existsSync(join(rootNm, 'firebase'))) {
    symlinkSync(join(rootNm, 'firebase'), join(nm, 'firebase'));
  }

  writeFileSync(join(projectDir, 'package.json'), JSON.stringify({ name: 'soak-workload', type: 'module' }));
  writeFileSync(
    join(projectDir, 'firestore.rules'),
    `rules_version = '2';\nservice cloud.firestore {\n  match /databases/{database}/documents {\n    match /{document=**} { allow read, write: if request.auth != null; }\n  }\n}`,
  );
  writeFileSync(
    join(projectDir, 'storage.rules'),
    `rules_version = '2';\nservice firebase.storage {\n  match /b/{bucket}/o {\n    match /{allPaths=**} { allow read, write: if request.auth != null; }\n  }\n}`,
  );
  writeFileSync(join(projectDir, 'workload.mjs'), buildWorkloadScript());

  const hostProcess = spawn(
    process.execPath,
    [
      '--expose-gc',
      cliPath,
      'sandbox',
      '--hosted',
      '--no-open',
      '--bridge',
      '--ui',
      '--port',
      '0',
      '--json',
      '--no-cache',
      '--no-capture',
      '--',
      'node',
      'workload.mjs',
    ],
    {
      cwd: projectDir,
      env: { ...process.env, CI: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  const readyPromise = Promise.withResolvers<{ url: string; port: number }>();
  let statsPort: number | null = null;
  let stdout = '';
  let stderr = '';

  hostProcess.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
    for (const line of stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(trimmed) as { url?: string; port?: number };
        if (parsed.url && parsed.port) readyPromise.resolve({ url: parsed.url, port: parsed.port });
      } catch {}
    }
  });
  hostProcess.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
    const match = stderr.match(/WORKLOAD_STATS_PORT:(\d+)/);
    if (match?.[1]) statsPort = parseInt(match[1], 10);
  });
  hostProcess.once('error', (err) => readyPromise.reject(err));
  hostProcess.once('close', (code) => {
    readyPromise.reject(new Error(`Host process exited with code ${code}.\nStderr: ${stderr}\nStdout: ${stdout}`));
  });

  let churning = true;
  const samples: SoakSample[] = [];
  const startTime = Date.now();
  const deadline = startTime + durationSeconds * 1000;

  try {
    const ready = await readyPromise.promise;
    console.log(`Host ready at: ${ready.url}`);
    const servePointer = JSON.parse(readFileSync(join(projectDir, '.pyric', 'serve.json'), 'utf8')) as {
      token?: string;
    };
    const sessionHeaders: Record<string, string> = servePointer.token
      ? { 'x-pyric-session-token': servePointer.token }
      : {};

    const churnEndpoint = ready.url.replace(/^http/, 'ws') + '/__pyric/sandbox';
    const churnTask = (async () => {
      let clientId = 0;
      while (churning) {
        try {
          const { WebSocket } = await import('ws');
          const socket = new WebSocket(churnEndpoint, { headers: sessionHeaders });
          await new Promise<void>((res) => {
            const timeout = setTimeout(() => { socket.terminate(); res(); }, 2000);
            socket.on('open', () => {
              socket.send(JSON.stringify({
                type: 'hello',
                clientSessionId: `soak-client-${clientId++}`,
                instanceId: 'soak-instance',
              }));
            });
            socket.on('close', () => { clearTimeout(timeout); res(); });
            socket.on('error', () => { clearTimeout(timeout); res(); });
          });
        } catch {}
        await new Promise((r) => setTimeout(r, 800));
      }
    })();

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, sampleIntervalSeconds * 1000));
      const elapsedSeconds = Math.round((Date.now() - startTime) / 1000);
      try {
        const diagRes = await fetch(`${ready.url}/__pyric/diagnostics`, { headers: sessionHeaders });
        if (!diagRes.ok) continue;
        const diag = (await diagRes.json()) as {
          server?: { memory?: { rss: number; heapUsed: number; heapTotal: number } };
        };
        const mem = diag.server?.memory;
        let writes = 0;
        let storageMb = 0;
        let authOps = 0;
        if (statsPort) {
          try {
            const statsRes = await fetch(`http://127.0.0.1:${statsPort}`);
            const stats = (await statsRes.json()) as { writes?: number; storageMb?: number; authOps?: number };
            writes = stats.writes ?? 0;
            storageMb = Math.round(stats.storageMb ?? 0);
            authOps = stats.authOps ?? 0;
          } catch {}
        }
        if (mem) {
          const sample: SoakSample = {
            timestamp: Date.now(),
            uptimeSeconds: elapsedSeconds,
            rssMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
            heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
            heapTotalMb: Math.round((mem.heapTotal / (1024 * 1024)) * 10) / 10,
            writesTotal: writes,
            storageMbTotal: storageMb,
            authTotal: authOps,
          };
          samples.push(sample);
          const mins = Math.floor(elapsedSeconds / 60).toString().padStart(2, '0');
          const secs = (elapsedSeconds % 60).toString().padStart(2, '0');
          console.log(
            `[${mins}:${secs}] RSS: ${sample.rssMb.toFixed(1)} MiB | Heap: ${sample.heapUsedMb.toFixed(1)} MiB (Total: ${sample.heapTotalMb.toFixed(1)} MiB) | Writes: ${writes} | Storage: ${storageMb} MiB | Auth: ${authOps}`,
          );
        }
      } catch (err) {
        console.warn(`Sample failed at ${elapsedSeconds}s:`, err);
      }
    }
    churning = false;
    await churnTask;
  } finally {
    churning = false;
    hostProcess.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 2000));
    try { rmSync(projectDir, { recursive: true, force: true }); } catch {}
  }

  console.log('\n=== Soak Run Complete ===');
  const report = summarizeAndEvaluateSoak(samples, durationSeconds, options.ceilings);
  const reportPath = resolve(options.reportPath ?? join(repoRoot, 'scripts/diagnostics/soak-results.json'));
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Detailed soak report saved to ${reportPath}`);
  return report;
}

export function checkReportFile(filePath: string, ceilings: Partial<SoakCeilings> = {}): SoakVerdict {
  const raw = JSON.parse(readFileSync(resolve(filePath), 'utf8')) as unknown;
  const samples = extractSamplesFromReport(raw);
  return evaluateSoakVerdict(samples, ceilings);
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return resolve(entry) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  const parsed = parseCliArgs(process.argv.slice(2));
  const run = parsed.checkReportPath
    ? Promise.resolve(checkReportFile(parsed.checkReportPath))
    : runMemorySoak({
        durationMinutes: parsed.durationMinutes,
        sampleIntervalSeconds: parsed.intervalSeconds,
        reportPath: parsed.reportPath,
      }).then((report) => report.verdict);

  run
    .then((verdict) => {
      console.log(`SOAK_VERDICT_JSON:${JSON.stringify(verdict)}`);
      if (!verdict.passed) {
        console.error('Soak memory ceiling verdict FAILED:', verdict.failures.join('; '));
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error('Soak failed:', err);
      process.exit(1);
    });
}
