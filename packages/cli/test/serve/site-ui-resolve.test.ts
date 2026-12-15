/** Site UI directory resolution and DOCS_BASE=/__pyric/ui/ verification (#390). */
import { describe, expect, it } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveSiteUiDir } from '../../src/serve/bundler.js';
import { useTempDirs } from '../use-temp-dirs.js';

const makeTempDir = useTempDirs('pyric-site-ui-resolve-');

function writeSiteBuild(root: string, base: string, extraScript = ''): void {
  mkdirSync(join(root, 'studio'), { recursive: true });
  writeFileSync(join(root, 'studio-routes.json'), JSON.stringify({ routes: ['studio'] }));
  const html = [
    '<!doctype html>',
    '<html lang="en"><head>',
    `<link rel="icon" type="image/svg+xml" href="${base}pyric-logo.svg" />`,
    `<link rel="stylesheet" href="${base}_astro/studio.abc123.css" />`,
    '<link rel="stylesheet" href="https://use.typekit.net/jwb3ycu.css" />',
    extraScript,
    '</head><body>',
    `<astro-island component-url="${base}_astro/StudioApp.def456.js" renderer-url="${base}_astro/client.789.js"></astro-island>`,
    '</body></html>',
  ].join('\n');
  writeFileSync(join(root, 'index.html'), html);
  writeFileSync(join(root, 'studio', 'index.html'), html);
}

describe('resolveSiteUiDir (#390)', () => {
  it('selects the first existing minimal site tree or returns null when absent', () => {
    const root = makeTempDir();
    const missing = join(root, 'missing');
    const site = join(root, 'site');
    mkdirSync(join(site, 'assets'), { recursive: true });
    writeFileSync(join(site, 'studio-routes.json'), JSON.stringify({ routes: [] }));

    expect(resolveSiteUiDir([missing, site])).toBe(site);
    expect(resolveSiteUiDir([missing])).toBeNull();
  });

  it('accepts a fallback packages/site-docs/dist build compiled with DOCS_BASE=/__pyric/ui/', () => {
    const root = makeTempDir();
    const missingEmbedded = join(root, 'site-ui');
    const fallbackDist = join(root, 'site-docs-dist');
    writeSiteBuild(
      fallbackDist,
      '/__pyric/ui/',
      '<script type="module" src="/__pyric/sdk/init.js"></script>',
    );

    expect(resolveSiteUiDir([missingEmbedded, fallbackDist])).toBe(fallbackDist);
  });

  it('refuses a fallback build compiled with base / with an actionable rebuild error', () => {
    const root = makeTempDir();
    const missingEmbedded = join(root, 'site-ui');
    const wrongBaseDist = join(root, 'site-docs-dist');
    writeSiteBuild(wrongBaseDist, '/');

    expect(() => resolveSiteUiDir([missingEmbedded, wrongBaseDist])).toThrow(
      /base '\/' instead of '\/__pyric\/ui\/'.*DOCS_BASE=\/__pyric\/ui\/ bun run --cwd packages\/site-docs build/,
    );
  });

  it('refuses a fallback build compiled with a non-matching custom base path', () => {
    const root = makeTempDir();
    const wrongBaseDist = join(root, 'custom-base-dist');
    writeSiteBuild(wrongBaseDist, '/docs/');

    expect(() => resolveSiteUiDir([wrongBaseDist])).toThrow(/base '\/docs\/' instead of '\/__pyric\/ui\/'/);
  });

  it('refuses a manifest whose base disagrees with /__pyric/ui/', () => {
    const root = makeTempDir();
    const site = join(root, 'manifest-base');
    mkdirSync(site, { recursive: true });
    writeFileSync(join(site, 'studio-routes.json'), JSON.stringify({ routes: ['studio'], base: '/' }));

    expect(() => resolveSiteUiDir([site])).toThrow(/base '\/' instead of '\/__pyric\/ui\/'/);
  });

  it('returns a valid embedded site-ui without failing on a root-base fallback later in the list', () => {
    const root = makeTempDir();
    const embedded = join(root, 'embedded-site-ui');
    const publicSiteDist = join(root, 'public-site-dist');
    writeSiteBuild(embedded, '/__pyric/ui/');
    writeSiteBuild(publicSiteDist, '/');

    expect(resolveSiteUiDir([embedded, publicSiteDist])).toBe(embedded);
  });
});
