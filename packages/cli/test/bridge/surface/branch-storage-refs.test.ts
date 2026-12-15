import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeSandbox } from 'pyric/sandbox';
import { branchDirectory } from 'pyric/sandbox/branches/store';
import type { CheckpointBackend } from 'pyric/sandbox/checkpoints';
import {
  readBranchStorageReferences,
  syncHostedBranchObjects,
  usesReferenceBranchStorage,
} from '../../../src/bridge/surface/branch-storage-refs.js';
import { createSurfaceContext } from '../../../src/bridge/surface/context.js';
import type { BranchObjectReference, BranchObjectsStore } from '../../../src/bridge/surface/types.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);

const tempDirs: string[] = [];

function makeProjectDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pyric-branch-storage-refs-test-'));
  tempDirs.push(dir);
  return dir;
}

function writeBranchStorageFile(projectDir: string, branchName: string, sub: 'base' | 'state', content: string): void {
  const dir = join(branchDirectory(projectDir, branchName), sub);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'storage.json'), content, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('readBranchStorageReferences', () => {
  it('returns an empty list when branch storage files do not exist', () => {
    const projectDir = makeProjectDir();
    expect(readBranchStorageReferences(projectDir, 'missing')).toEqual([]);
  });

  it('unions, deduplicates, and sorts valid SHA-256 references from base and state storage.json', () => {
    const projectDir = makeProjectDir();
    writeBranchStorageFile(
      projectDir,
      'exp',
      'base',
      JSON.stringify([
        { path: 'videos/b.mp4', sha256: HASH_B, size: 2048 },
        { path: 'notes/inline.txt', contentBase64: 'aGVsbG8=' },
        { path: 'videos/a.mp4', sha256: HASH_A, size: 0 },
      ]),
    );
    writeBranchStorageFile(
      projectDir,
      'exp',
      'state',
      JSON.stringify([
        { path: 'videos/b-renamed.mp4', sha256: HASH_B, size: 9999 },
        { path: 'videos/c.mp4', sha256: HASH_C, size: 4096 },
      ]),
    );

    expect(readBranchStorageReferences(projectDir, 'exp')).toEqual([
      { sha256: HASH_A, size: 0, path: 'videos/a.mp4' },
      { sha256: HASH_B, size: 2048, path: 'videos/b.mp4' },
      { sha256: HASH_C, size: 4096, path: 'videos/c.mp4' },
    ]);
  });

  it('ignores malformed hashes, invalid sizes, non-object items, and corrupt JSON files', () => {
    const projectDir = makeProjectDir();
    writeBranchStorageFile(projectDir, 'corrupt', 'base', '{not valid json');
    writeBranchStorageFile(
      projectDir,
      'corrupt',
      'state',
      JSON.stringify([
        null,
        'string-entry',
        ['nested-array'],
        { path: 'bad/upper.bin', sha256: 'A'.repeat(64), size: 10 },
        { path: 'bad/short.bin', sha256: 'deadbeef', size: 10 },
        { path: 'valid/neg-size.bin', sha256: HASH_A, size: -1 },
        { path: 'valid/float-size.bin', sha256: HASH_B, size: 12.5 },
        { sha256: HASH_C, size: 64 },
      ]),
    );

    expect(readBranchStorageReferences(projectDir, 'corrupt')).toEqual([
      { sha256: HASH_A, path: 'valid/neg-size.bin' },
      { sha256: HASH_B, path: 'valid/float-size.bin' },
      { sha256: HASH_C, size: 64 },
    ]);

    writeBranchStorageFile(projectDir, 'non-array', 'base', JSON.stringify({ not: 'an-array' }));
    expect(readBranchStorageReferences(projectDir, 'non-array')).toEqual([]);
  });
});

describe('usesReferenceBranchStorage', () => {
  it('returns true when branchObjects or a reference checkpoint backend is attached', () => {
    const projectDir = makeProjectDir();
    const sandbox = initializeSandbox();
    const stubBranchObjects: BranchObjectsStore = {
      storage: 'reference',
      set() {},
      remove() {},
      list() { return []; },
    };
    const inlineCheckpoints: CheckpointBackend = {
      storage: 'inline',
      async write() {},
      async read() { return null; },
      async list() { return []; },
      async remove() { return false; },
    };
    const refCheckpoints: CheckpointBackend = {
      ...inlineCheckpoints,
      storage: 'reference',
    };

    try {
      expect(usesReferenceBranchStorage(createSurfaceContext(sandbox, projectDir))).toBe(false);
      expect(
        usesReferenceBranchStorage(createSurfaceContext(sandbox, projectDir, undefined, inlineCheckpoints)),
      ).toBe(false);
      expect(
        usesReferenceBranchStorage(createSurfaceContext(sandbox, projectDir, undefined, refCheckpoints)),
      ).toBe(true);
      expect(
        usesReferenceBranchStorage(
          createSurfaceContext(sandbox, projectDir, undefined, undefined, stubBranchObjects),
        ),
      ).toBe(true);
    } finally {
      sandbox.dispose();
    }
  });
});

describe('syncHostedBranchObjects', () => {
  it('is a no-op without branchObjects and forwards extracted refs when present', () => {
    const projectDir = makeProjectDir();
    writeBranchStorageFile(
      projectDir,
      'feature',
      'base',
      JSON.stringify([{ path: 'media/clip.mp4', sha256: HASH_A, size: 1024 }]),
    );

    const sandbox = initializeSandbox();
    const recorded: Array<{ branchName: string; refs: readonly BranchObjectReference[] }> = [];
    const stubBranchObjects: BranchObjectsStore = {
      storage: 'reference',
      set(branchName, refs) {
        recorded.push({ branchName, refs });
      },
      remove() {},
      list() { return []; },
    };

    try {
      const plainCtx = createSurfaceContext(sandbox, projectDir);
      expect(() => syncHostedBranchObjects(plainCtx, 'feature')).not.toThrow();
      expect(recorded).toEqual([]);

      const hostedCtx = createSurfaceContext(sandbox, projectDir, undefined, undefined, stubBranchObjects);
      syncHostedBranchObjects(hostedCtx, 'feature');
      expect(recorded).toEqual([
        {
          branchName: 'feature',
          refs: [{ sha256: HASH_A, size: 1024, path: 'media/clip.mp4' }],
        },
      ]);
    } finally {
      sandbox.dispose();
    }
  });
});
