/**
 * Guardrail 3 — Scenario public-surface-only gate.
 *
 * Ensures feature integration scenarios under `test/apps/` exercise Pyric's
 * real user-facing surfaces (Firebase SDK imports, `pyric` CLI commands, MCP
 * tools, Studio UI) instead of bypassing them with raw `/__pyric/sandbox`
 * WebSockets or raw internal worker op `method:` literals.
 *
 * Only dedicated low-level transport/security boundary scenarios (origin
 * refusal, loopback binding, slow-consumer eviction, abrupt disconnect) are
 * listed in the self-tightening allowlist below.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
const APPS_DIR = join(REPO_ROOT, 'test/apps');
const EXTENSIONS = new Set(['.ts', '.js', '.mjs']);
const SKIP_DIRS = new Set(['node_modules', 'dist', '.next', '.astro', 'build']);

const RAW_SANDBOX_WS = /\/__pyric\/sandbox\b/;
const RAW_WORKER_OP =
  /\bmethod\s*:\s*['"](?:crashlytics|appCheck|messaging|ai|rtdb|storage|auth|firestore)\.[a-zA-Z]+['"]/;

/**
 * Dedicated low-level transport & security boundary scenarios explicitly
 * testing WebSocket upgrade refusal, loopback binding, slow-consumer eviction,
 * or abrupt socket disconnect cleanup. Service feature scenarios MUST NOT be
 * added here — migrate them to `pyric` CLI commands or SDK imports instead.
 */
const ALLOWED_BOUNDARY_FILES: Readonly<Record<string, string>> = {
  'test/apps/dev-routes-refuse-other-origins/scenario.ts':
    'Security boundary test verifying WebSocket origin header refusal on /__pyric/sandbox.',
  'test/apps/host-closes-silent-consumer/consumer.mjs':
    'Transport test triggering abrupt disconnect presence cleanup over sandbox.channel.op.',
  'test/apps/hosted-bridge-refuses-other-local-port/scenario.ts':
    'Security boundary test verifying cross-port browser WebSocket refusal on /__pyric/sandbox.',
  'test/apps/hosted-state-stays-on-loopback/scenario.ts':
    'Security boundary test verifying non-loopback upgrade refusal on /__pyric/sandbox.',
  'test/apps/next-rewrite-keeps-host-local/scenario.ts':
    'Security boundary test verifying Next.js rewrite keeps /__pyric/sandbox loopback-only.',
  'test/apps/remote-sandbox-discovery/close-with-ondisconnect.mjs':
    'Transport test verifying onDisconnect execution when a remote child exits.',
  'test/apps/slow-observation-consumer/raw-ws-client.ts':
    'Transport test helper simulating a stalled WebSocket observation reader.',
};

function collectFiles(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    const stats = statSync(full);
    if (stats.isDirectory()) collectFiles(full, out);
    else if (EXTENSIONS.has(extname(name))) out.push(full);
  }
}

interface Violation {
  readonly file: string;
  readonly line: number;
  readonly kind: 'raw-sandbox-ws' | 'raw-worker-op';
  readonly snippet: string;
}

function scanScenarios(): Violation[] {
  const files: string[] = [];
  collectFiles(APPS_DIR, files);
  const hits: Violation[] = [];
  for (const file of files.sort()) {
    const rel = relative(REPO_ROOT, file).replaceAll('\\', '/');
    const lines = readFileSync(file, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      if (RAW_SANDBOX_WS.test(line)) {
        hits.push({ file: rel, line: i + 1, kind: 'raw-sandbox-ws', snippet: trimmed.slice(0, 120) });
      }
      if (RAW_WORKER_OP.test(line)) {
        hits.push({ file: rel, line: i + 1, kind: 'raw-worker-op', snippet: trimmed.slice(0, 120) });
      }
    }
  }
  return hits;
}

describe('scenario public-surface-only gate', () => {
  const hits = scanScenarios();

  test('no feature scenario opens raw /__pyric/sandbox WebSockets or sends internal worker op literals', () => {
    const unapproved = hits.filter((hit) => !(hit.file in ALLOWED_BOUNDARY_FILES));
    const message = unapproved
      .map((h) => `${h.file}:${h.line} [${h.kind}]: ${h.snippet}`)
      .join('\n');
    expect(unapproved, message).toEqual([]);
  });

  test('every allowlisted transport/security boundary file still requires its exception', () => {
    const seen = new Set(hits.map((h) => h.file));
    const stale = Object.keys(ALLOWED_BOUNDARY_FILES).filter((file) => !seen.has(file));
    expect(stale, `Remove stale allowlist entries: ${stale.join(', ')}`).toEqual([]);
  });
});
