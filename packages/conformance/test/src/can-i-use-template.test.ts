import { beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderBrowserQuery, renderCliQuery } from '../../src/can-i-use-template.ts';
import { deriveConformanceModel, type ConformanceModel, type FeatureClaim, type FeatureSupport } from '../../src/conformance-model.ts';
import { buildConformanceDocsPages, renderCompactDocsProjectionModule } from '../../src/docs-projection.ts';

/** Long enough that a repeat is shared prose from one registry row, not a
 * short stock phrase such as the unmirrored-type caveat. */
const PROSE_CAVEAT_LENGTH = 80;

let model: ConformanceModel;
let cliSource: string;
beforeAll(async () => {
  model = await deriveConformanceModel();
  cliSource = renderCliQuery(model);
}, 60_000);

async function loadSupports(source: string, prefix = 'can-i-use-browser-'): Promise<unknown> {
  const path = join(mkdtempSync(join(tmpdir(), prefix)), 'projection.ts');
  writeFileSync(path, source);
  const projection = await import(path) as { CONFORMANCE_SUPPORTS: unknown };
  return projection.CONFORMANCE_SUPPORTS;
}

async function loadDocsPages(source: string): Promise<unknown> {
  const path = join(mkdtempSync(join(tmpdir(), 'conformance-docs-')), 'projection.ts');
  writeFileSync(path, source);
  const projection = await import(path) as { CONFORMANCE_DOCS_PAGES: unknown };
  return projection.CONFORMANCE_DOCS_PAGES;
}

function syntheticSupport(
  feature: string,
  caveats: string[],
  summary = `${feature} summary`,
  claims: FeatureClaim[] = [],
): FeatureSupport {
  return {
    feature,
    surface: 'storage',
    importPaths: ['pyric/storage'],
    evidenceSlug: 'storage',
    availability: 'available',
    fidelity: 'diverged',
    assurance: 'eligible',
    summary,
    caveats,
    claims,
  };
}

describe('can-i-use source template', () => {
  it('keeps the generated public availability type identical to the model contract', () => {
    expect(cliSource).toContain("export type Availability = 'available' | 'experimental' | 'unavailable' | 'deferred' | 'out-of-scope';");
    expect(cliSource).toContain('importPaths: readonly string[]; evidenceSlug: string;');
    expect(cliSource).toContain("export type FeatureClaimKind = 'runtime-export' | 'type-export' | 'registry-row' | 'rules-construct';");
    expect(cliSource).toContain('export const CONFORMANCE_IMPORT_EVIDENCE');
    expect(cliSource).toContain('export interface CanIUseOptions');
    expect(Buffer.byteLength(cliSource)).toBeLessThan(450_000);
  });

  it('does not encode live GitHub issue state in generated query data', async () => {
    expect(cliSource).not.toContain('github.com/davideast/pyric/issues/201');
    expect(cliSource).not.toContain('github.com/davideast/pyric/issues/205');
    const decoded = JSON.stringify(await loadSupports(cliSource, 'can-i-use-cli-'));
    expect(decoded).not.toContain('github.com/davideast/pyric/issues/201');
    expect(decoded).not.toContain('github.com/davideast/pyric/issues/205');
  });

  it('decodes every CLI support row and claim to exactly the model answer it was rendered from', async () => {
    const cli = await loadSupports(cliSource, 'can-i-use-cli-') as readonly FeatureSupport[];
    expect(cli).toEqual(model.supports);
    expect(JSON.stringify(cli)).toBe(JSON.stringify(model.supports));
    expect(new Set(cli.map(({ importPaths }) => importPaths)).size).toBe(cli.length);
    const claimEvidenceLists = cli.flatMap(({ claims }) => claims.map(({ evidence }) => evidence));
    expect(new Set(claimEvidenceLists).size).toBe(claimEvidenceLists.length);
  }, 60_000);

  it('round-trips export shorthands, shared claims, and special characters through the CLI projection', async () => {
    const special = 'quote " backslash \\ newline \n tab \t separator \u2028 emoji \u{1F600} `code` ${template} </script>';
    const sharedClaim: FeatureClaim = {
      id: 'storage#1',
      kind: 'registry-row',
      surface: 'storage',
      behavior: `shared behavior ${special}`,
      status: 'conforms',
      evidence: ['obs:one', special],
      assurance: 'eligible',
    };
    const runtimeShorthand: FeatureClaim = {
      id: 'storage:runtime:first',
      kind: 'runtime-export',
      surface: 'storage',
      behavior: 'first is exported by the Pyric mirror',
      status: 'mapped',
      evidence: [],
      assurance: 'not-applicable',
    };
    const typeShorthand: FeatureClaim = {
      id: 'storage:type:second',
      kind: 'type-export',
      surface: 'storage',
      behavior: 'second is exported in the Pyric type namespace',
      status: 'mapped',
      evidence: [],
      assurance: 'not-applicable',
    };
    const customSurfaceClaim: FeatureClaim = {
      id: 'custom:1',
      kind: 'runtime-export',
      surface: 'custom-surface',
      behavior: 'non-shorthand export claim',
      status: 'deferred',
      evidence: ['ref-1'],
      assurance: 'ineligible',
    };
    const supports = [
      syntheticSupport('first', ['shared', special], 'first summary', [runtimeShorthand, sharedClaim]),
      syntheticSupport('second', ['shared'], 'custom standalone summary', [typeShorthand, sharedClaim, customSurfaceClaim]),
    ];
    const synthetic: ConformanceModel = { ...model, supports };
    const decoded = await loadSupports(renderCliQuery(synthetic), 'can-i-use-cli-synth-');
    expect(decoded).toEqual(supports);
    expect(JSON.stringify(decoded)).toBe(JSON.stringify(supports));
  });

  it('compacts the conformance docs projection without changing any rendered page', async () => {
    const source = renderCompactDocsProjectionModule(model);
    expect(Buffer.byteLength(source)).toBeLessThan(450_000);
    const decoded = await loadDocsPages(source);
    const expected = buildConformanceDocsPages(model);
    expect(decoded).toEqual(expected);
    expect(JSON.stringify(decoded)).toBe(JSON.stringify(expected));
  }, 60_000);

  it('keeps claim evidence out of the compact browser projection', () => {
    const source = renderBrowserQuery(model);
    expect(source).toContain('export interface BrowserFeatureSupport');
    expect(source).not.toContain('FeatureClaim');
    expect(source).not.toContain('"claims":');
    expect(Buffer.byteLength(source)).toBeLessThan(400_000);
  });

  it('stores each shared summary suffix once in the browser projection', () => {
    const source = renderBrowserQuery(model);
    const suffixes = model.supports
      .filter((support) => support.summary.startsWith(support.feature))
      .map((support) => support.summary.slice(support.feature.length));
    const sharedSuffix = suffixes.find(
      (suffix, index, all) => suffix.length > 30 && all.indexOf(suffix) !== index,
    );
    expect(sharedSuffix).toBeDefined();
    expect(source.split(JSON.stringify(sharedSuffix)).length - 1).toBe(1);
  });

  it('stores each shared caveat text once in the browser projection', () => {
    const source = renderBrowserQuery(model);
    const shared = model.supports
      .flatMap(({ caveats }) => caveats)
      .find((caveat, index, all) => caveat.length > PROSE_CAVEAT_LENGTH && all.indexOf(caveat) !== index);
    expect(shared).toBeDefined();
    expect(source.split(JSON.stringify(shared)).length - 1).toBe(1);
  });

  it('renders browser supports as positional rows instead of repeating field names', () => {
    const source = renderBrowserQuery(model);
    for (const field of ['feature', 'surface', 'importPaths', 'evidenceSlug', 'availability', 'fidelity', 'assurance', 'summary', 'caveats']) {
      expect(source).not.toContain(`"${field}":`);
    }
  });

  it('decodes every browser support row to exactly the model answer it was rendered from', async () => {
    const browser = await loadSupports(renderBrowserQuery(model));
    const expected = model.supports.map(({ claims: _claims, ...support }) => support);
    expect(browser).toEqual(expected);
    expect(JSON.stringify(browser)).toBe(JSON.stringify(expected));
  }, 60_000);

  it('gives each decoded browser row its own import path list', async () => {
    const browser = await loadSupports(renderBrowserQuery(model)) as FeatureSupport[];
    const lists = browser.map(({ importPaths }) => importPaths);
    expect(new Set(lists).size).toBe(lists.length);
  }, 60_000);

  it('round-trips repeated, empty, custom-summary, and special-character rows through the browser projection', async () => {
    const special = 'quote " backslash \\ newline \n tab \t separator \u2028 emoji \u{1F600} `code` ${template} </script>';
    const supports = [
      syntheticSupport('first', ['shared', special, '', 'shared']),
      syntheticSupport('second', ['', 'only-second', special]),
      syntheticSupport('third', [], 'custom standalone summary without feature prefix'),
      syntheticSupport('fourth', ['shared', 'shared', 'shared']),
    ];
    const synthetic: ConformanceModel = { ...model, supports };
    const browser = await loadSupports(renderBrowserQuery(synthetic));
    expect(browser).toEqual(supports.map(({ claims: _claims, ...support }) => support));
  });
});
