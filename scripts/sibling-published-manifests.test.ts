import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dir, '..');

const SIBLING_PACKAGES = [
  { dir: 'packages/pyric', expectedFiles: ['dist', 'README.md', 'LICENSE'] },
  { dir: 'packages/pyric-admin', expectedFiles: ['dist', 'README.md', 'LICENSE'] },
  { dir: 'packages/ui', expectedFiles: ['dist', 'README.md', 'LICENSE'] },
  { dir: 'packages/create-pyric', expectedFiles: ['dist', 'templates', 'README.md', 'LICENSE'] },
] as const;

describe('sibling lockstep package manifests and build configs', () => {
  for (const pkg of SIBLING_PACKAGES) {
    test(`${pkg.dir} omits raw src/ from published files and disables emitted source maps`, () => {
      const manifest = JSON.parse(
        readFileSync(join(REPO_ROOT, pkg.dir, 'package.json'), 'utf8'),
      ) as { files?: string[] };
      const tsconfig = JSON.parse(
        readFileSync(join(REPO_ROOT, pkg.dir, 'tsconfig.json'), 'utf8'),
      ) as {
        compilerOptions?: {
          declaration?: boolean;
          declarationMap?: boolean;
          sourceMap?: boolean;
        };
      };

      expect(manifest.files).toEqual([...pkg.expectedFiles]);
      expect(tsconfig.compilerOptions?.declaration).toBe(true);
      expect(tsconfig.compilerOptions?.declarationMap).toBe(false);
      expect(tsconfig.compilerOptions?.sourceMap).toBe(false);
    });
  }
});
