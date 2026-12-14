/**
 * Locate and validate the built Astro documentation + Studio tree served under
 * `/__pyric/ui/`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE_UI_BASE = '/__pyric/ui/';

const ASSET_ATTR_RE = /(?:href|src|component-url|renderer-url)\s*=\s*["'](\/[^"'?#\s]+)["']/gi;
const STATIC_ASSET_EXT_RE = /\.(?:js|mjs|css|svg|png|ico|woff|woff2)$/i;

function normalizeBase(base: string): string {
  const withLead = base.startsWith('/') ? base : `/${base}`;
  return withLead.endsWith('/') ? withLead : `${withLead}/`;
}

function isStaticSiteAssetPath(urlPath: string): boolean {
  if (urlPath.startsWith('//')) return false;
  if (urlPath.includes('/_astro/') || urlPath.endsWith('/pyric-logo.svg') || urlPath.startsWith('/assets/')) {
    return true;
  }
  if (urlPath.startsWith('/__pyric/')) return false;
  return STATIC_ASSET_EXT_RE.test(urlPath);
}

function inferBuiltBase(urlPath: string): string {
  const astroIdx = urlPath.indexOf('/_astro/');
  if (astroIdx === 0) return '/';
  if (astroIdx > 0) return normalizeBase(urlPath.slice(0, astroIdx));
  if (urlPath === '/pyric-logo.svg' || urlPath.startsWith('/assets/')) return '/';
  const logoIdx = urlPath.indexOf('/pyric-logo.svg');
  if (logoIdx > 0) return normalizeBase(urlPath.slice(0, logoIdx));
  return '/';
}

function mismatchError(dir: string, detectedBase: string): Error {
  return new Error(
    `pyric sandbox: built Studio/docs site at ${dir} was compiled with base '${detectedBase}' instead of '${SITE_UI_BASE}', ` +
      `so assets under ${SITE_UI_BASE} would 404. Rebuild with ` +
      `\`DOCS_BASE=${SITE_UI_BASE} bun run --cwd packages/site-docs build\` (or \`bash scripts/build.sh\`).`,
  );
}

function verifyManifestBase(dir: string): void {
  const manifestPath = join(dir, 'studio-routes.json');
  if (!existsSync(manifestPath)) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    return;
  }
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const base = (parsed as { base?: unknown }).base;
    if (typeof base === 'string' && normalizeBase(base) !== SITE_UI_BASE) {
      throw mismatchError(dir, normalizeBase(base));
    }
  }
}

function verifyHtmlBase(dir: string): void {
  for (const rel of ['studio/index.html', 'index.html']) {
    const htmlPath = join(dir, rel);
    if (!existsSync(htmlPath)) continue;
    const html = readFileSync(htmlPath, 'utf8');
    ASSET_ATTR_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ASSET_ATTR_RE.exec(html)) !== null) {
      const urlPath = match[1];
      if (urlPath === undefined || !isStaticSiteAssetPath(urlPath)) continue;
      if (!urlPath.startsWith(SITE_UI_BASE)) {
        throw mismatchError(dir, inferBuiltBase(urlPath));
      }
    }
  }
}

/** Verify a resolved Astro site-ui directory was compiled with `DOCS_BASE=/__pyric/ui/`. */
function assertSiteUiBase(dir: string): void {
  verifyManifestBase(dir);
  verifyHtmlBase(dir);
}

/** Resolve the unified Astro documentation + Studio tree embedded by the build. */
export function resolveSiteUiDir(
  candidates: readonly string[] = [
    fileURLToPath(new URL('./site-ui/', import.meta.url)),
    fileURLToPath(new URL('../../../site-docs/dist/', import.meta.url)),
  ],
): string | null {
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    assertSiteUiBase(candidate);
    return candidate;
  }
  return null;
}
