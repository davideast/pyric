import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const cliRoot = resolve(import.meta.dir, '..');

describe('published @pyric/cli manifest and build config', () => {
  test('omits raw src/ from published npm files and disables emitted source maps', () => {
    const manifest = JSON.parse(readFileSync(join(cliRoot, 'package.json'), 'utf8')) as {
      files?: string[];
    };
    const tsconfig = JSON.parse(readFileSync(join(cliRoot, 'tsconfig.json'), 'utf8')) as {
      compilerOptions?: {
        declaration?: boolean;
        declarationMap?: boolean;
        sourceMap?: boolean;
      };
    };

    expect(manifest.files).toEqual(['dist', 'README.md', 'LICENSE']);
    expect(tsconfig.compilerOptions?.declaration).toBe(true);
    expect(tsconfig.compilerOptions?.declarationMap).toBe(false);
    expect(tsconfig.compilerOptions?.sourceMap).toBe(false);
  });
});
