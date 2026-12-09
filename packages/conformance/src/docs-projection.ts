import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import type { ConformanceModel } from './conformance-model.ts';
import { compatibilitySlug } from './docs-routes.ts';
import {
  SCOREBOARD_PATH,
  compatibilityPageCatalog,
  renderAllCompatibilityMarkdown,
} from './generate-docs.ts';

export interface ConformanceDocsPageEntry {
  slug: string;
  label: string;
  title: string;
  markdown: string;
}

export function buildConformanceDocsPages(model: ConformanceModel): ConformanceDocsPageEntry[] {
  const catalog = compatibilityPageCatalog(model);
  const rendered = renderAllCompatibilityMarkdown(model);
  return catalog.map(({ path, label }) => {
    const markdown = rendered.get(path);
    if (markdown === undefined) {
      throw new Error(`docs projection: renderer produced no page for ${path}`);
    }
    const slug = path === SCOREBOARD_PATH ? 'conformance-scores' : compatibilitySlug(path);
    const title = markdown.match(/^#\s+(.+)$/m)?.[1]?.replace(/`/g, '') ?? label;
    return { slug, label, title, markdown };
  });
}

/** Bake the rendered conformance pages into a compact Node-only module for
 * `@pyric/cli/conformance/docs`. The page JSON is Brotli-compressed inline so
 * the published package ships ~350 KB (~265 KB gzipped) instead of ~2.5 MB raw
 * while preserving the exact `CONFORMANCE_DOCS_PAGES` array at import time. */
export function renderCompactDocsProjectionModule(model: ConformanceModel): string {
  const pages = buildConformanceDocsPages(model);
  const encoded = brotliCompressSync(Buffer.from(JSON.stringify(pages), 'utf8'), {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 10,
      [zlibConstants.BROTLI_PARAM_LGWIN]: 24,
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
    },
  }).toString('base64');
  return [
    '// GENERATED FILE. Do not edit or commit.',
    '// Regenerate: bun run compat:conformance',
    '// Source: the central conformance model; pages are rendered projections.',
    "import { brotliDecompressSync } from 'node:zlib';",
    'export interface ConformanceDocsPage {',
    '  /** Public docs route slug under /docs/. */',
    '  slug: string;',
    '  /** Short catalog label (nav / listings). */',
    '  label: string;',
    '  /** The page h1, plain text. */',
    '  title: string;',
    '  /** Full page markdown, ready to render. */',
    '  markdown: string;',
    '}',
    `const ENCODED_PAGES_BR_B64 = ${JSON.stringify(encoded)};`,
    "export const CONFORMANCE_DOCS_PAGES: readonly ConformanceDocsPage[] = JSON.parse(brotliDecompressSync(Buffer.from(ENCODED_PAGES_BR_B64, 'base64')).toString('utf8')) as ConformanceDocsPage[];",
    '',
  ].join('\n');
}
