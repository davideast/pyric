/**
 * Hosted Storage reference tracking for persisted branches (#910).
 *
 * Bridges on-disk branch `storage.json` files (`base/` and `state/`) with the
 * Node host's SQLite `branch_objects` GC-root table.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { branchDirectory } from 'pyric/sandbox/branches/store';
import type { BranchObjectReference, SurfaceContext } from './types.js';

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Read every SHA-256 Storage object reference from `base/storage.json` and `state/storage.json`. */
export function readBranchStorageReferences(projectDir: string, branchName: string): BranchObjectReference[] {
  const dir = branchDirectory(projectDir, branchName);
  const byHash = new Map<string, BranchObjectReference>();
  for (const sub of ['base', 'state'] as const) {
    const filePath = join(dir, sub, 'storage.json');
    if (!existsSync(filePath)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    for (const entry of parsed) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      if (typeof record.sha256 !== 'string' || !SHA256_HEX.test(record.sha256)) continue;
      if (byHash.has(record.sha256)) continue;
      const size = typeof record.size === 'number' && Number.isSafeInteger(record.size) && record.size >= 0
        ? record.size
        : undefined;
      const path = typeof record.path === 'string' ? record.path : undefined;
      byHash.set(record.sha256, {
        sha256: record.sha256,
        ...(size !== undefined ? { size } : {}),
        ...(path !== undefined ? { path } : {}),
      });
    }
  }
  return [...byHash.values()].sort((a, b) => a.sha256.localeCompare(b.sha256));
}

/** Whether `ctx` runs against a reference-capable hosted Storage store. */
export function usesReferenceBranchStorage(ctx: SurfaceContext): boolean {
  return ctx.branchObjects !== undefined || ctx.checkpoints?.storage === 'reference';
}

/** Update SQLite `branch_objects` for `branchName` when running on a hosted runtime. */
export function syncHostedBranchObjects(ctx: SurfaceContext, branchName: string): void {
  if (ctx.branchObjects === undefined) return;
  ctx.branchObjects.set(branchName, readBranchStorageReferences(ctx.projectDir, branchName));
}
