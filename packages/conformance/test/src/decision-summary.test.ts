import { beforeAll, describe, expect, it } from 'bun:test';
import { deriveConformanceModel, type ConformanceModel } from '../../src/conformance-model.ts';
import {
  generatedRowLineNumbers,
  renderSurfaceMarkdown,
  scoreBlock,
  type DocumentationProjection,
} from '../../src/generate-docs.ts';

let model: ConformanceModel;
let projection: DocumentationProjection;

beforeAll(async () => {
  model = await deriveConformanceModel();
  projection = model.documentation;
}, 60_000);

function publishedRowsOf(surface: DocumentationProjection['registries'][number]) {
  return surface.blocks.flatMap((block) => {
    if (block.kind !== 'table' || block.publishInCompatibilityDocs === false) return [];
    return block.rows.filter((row) => row.publishInCompatibilityDocs !== false);
  });
}

describe('per-product conformance decision summary (#314)', () => {
  it('renders a compact six-part decision summary before the first matrix table on every product page', () => {
    for (const surface of projection.registries) {
      const markdown = renderSurfaceMarkdown(surface, projection);
      const summaryIndex = markdown.indexOf('<dl class="compat-decision-summary">');
      expect(summaryIndex, `${surface.surface} missing decision summary`).toBeGreaterThan(-1);

      const firstTableIndex = markdown.indexOf('| API | Category | Behavior | Status | Probe | # |');
      if (firstTableIndex !== -1) {
        expect(summaryIndex, `${surface.surface} summary must precede first matrix`).toBeLessThan(firstTableIndex);
      }

      for (const heading of [
        '<dt>Public API surface</dt>',
        '<dt>Behavioral conformance</dt>',
        '<dt>Important unsupported APIs</dt>',
        '<dt>Documented divergences</dt>',
        '<dt>Known bugs</dt>',
        '<dt>Unverified behavior</dt>',
      ]) {
        expect(markdown, `${surface.surface} missing ${heading}`).toContain(heading);
      }
    }
  });

  it('projects all five distinct status counts directly from each surface registry', () => {
    for (const surface of projection.registries) {
      const rows = publishedRowsOf(surface);
      const block = scoreBlock(surface, projection);
      expect(block).not.toBeNull();

      const countOf = (status: string) => rows.filter((row) => row.status === status).length;
      const conforms = countOf('conforms');
      const diverged = countOf('diverged-documented');
      const bugs = countOf('bug');
      const unsupported = countOf('unsupported');
      const unverified = countOf('unverified');

      expect(block).toContain(`<span class="compat-dot" data-status="ok"></span><strong>${conforms}</strong>`);
      expect(block).toContain(`<span class="compat-dot" data-status="diverged"></span><strong>${diverged}</strong>`);
      expect(block).toContain(`<span class="compat-dot" data-status="bug"></span><strong>${bugs}</strong>`);
      expect(block).toContain(`<span class="compat-dot" data-status="unsupported"></span><strong>${unsupported}</strong>`);
      expect(block).toContain(`<span class="compat-dot" data-status="unverified"></span><strong>${unverified}</strong>`);

      if (rows.length > 0) {
        expect(block).toContain('<div class="compat-stat-bar"');
      }
    }
  });

  it('keeps Functions and RTDB classified as an integration contract and links every emitted gap anchor to a real heading', () => {
    const functionsRtdb = projection.registries.find((r) => r.surface === 'functions-rtdb');
    if (!functionsRtdb) throw new Error('missing functions-rtdb registry');
    const rtdbBlock = scoreBlock(functionsRtdb, projection);
    expect(rtdbBlock).toContain('Integration contract');
    expect(rtdbBlock).toContain('1 of 4 triggers integrated');
    expect(rtdbBlock).toContain('<span class="compat-stat-pct">25%</span>');
    expect(rtdbBlock).not.toContain('of the public API supported');

    const headingByAnchor: Record<string, string> = {
      'documented-divergences': '### Documented divergences',
      bugs: '### Bugs',
      'not-implemented-yet': '### Not implemented yet',
      unverified: '### Unverified',
      'reviewed-public-runtime-gaps': '## Reviewed public-runtime gaps',
    };

    for (const surface of projection.registries) {
      const markdown = renderSurfaceMarkdown(surface, projection);
      const summary = markdown.match(/<dl class="compat-decision-summary">[\s\S]*?<\/dl>/)?.[0] ?? '';
      for (const [anchor, expectedHeading] of Object.entries(headingByAnchor)) {
        if (summary.includes(`href="#${anchor}"`)) {
          expect(markdown, `${surface.surface} links #${anchor} without ${expectedHeading}`).toContain(expectedHeading);
        }
      }
      // Line-number index remains strictly synchronized with rendered markdown.
      const lines = markdown.split('\n');
      for (const [rowId, lineNo] of generatedRowLineNumbers(surface, projection)) {
        expect(lines[lineNo - 1]?.startsWith('| '), `${surface.surface}:${rowId}`).toBe(true);
      }
    }
  });

  it('projects reviewed public-runtime unsupported APIs from the authoritative surface census', () => {
    const firestore = projection.registries.find((r) => r.surface === 'firestore');
    if (!firestore) throw new Error('missing firestore registry');
    const block = scoreBlock(firestore, projection);
    expect(block).toContain('public API supported');
    expect(block).toContain('runtime ');
    expect(block).toContain('types ');

    const firestoreCensus = projection.census.find((entry) => entry.surface === 'firestore');
    const dispositionCount = firestoreCensus?.runtime.dispositioned.length ?? 0;
    if (dispositionCount > 0) {
      expect(block).toContain(`${dispositionCount} reviewed public-runtime`);
      expect(block).toContain('href="#reviewed-public-runtime-gaps"');
    }
  });
});
