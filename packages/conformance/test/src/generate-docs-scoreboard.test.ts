import { beforeAll, describe, expect, it } from 'bun:test';
import { deriveConformanceModel, type ConformanceModel } from '../../src/conformance-model.ts';
import { renderScoreboardMarkdown } from '../../src/generate-docs.ts';

let model: ConformanceModel;
beforeAll(async () => {
  model = await deriveConformanceModel();
}, 60_000);

describe('generated conformance scoreboard', () => {
  it('publishes each Rules engine score from the canonical construct scorecards', () => {
    const markdown = renderScoreboardMarkdown(model);
    const rulesRow = markdown.match(
      /<tr class="compat-score-row--rules">[\s\S]*?<\/tr>/,
    )?.[0];

    expect(rulesRow).toBeDefined();
    expect(rulesRow).toContain('>Firestore Rules<');
    expect(rulesRow).toContain('>Storage Rules<');
    expect(rulesRow).toContain('>Realtime Database Rules<');
    expect(rulesRow).toContain('<span class="compat-score-pct">97.9%</span>');
    expect(rulesRow).toContain('137 of 140 rules-language constructs verified');
    expect(rulesRow).toContain('<span class="compat-score-pct">90.7%</span>');
    expect(rulesRow).toContain('127 of 140 rules-language constructs verified');
    expect(rulesRow).toContain('<span class="compat-score-pct">100%</span>');
    expect(rulesRow).toContain('91 of 91 rules-language constructs verified');
    expect(rulesRow).not.toContain('Gathering metrics');
  });

  it('publishes the Functions RTDB trigger census score without TBD while keeping HTTP and Callable honest', () => {
    const markdown = renderScoreboardMarkdown(model);
    const functionsRtdbRow = markdown.match(
      /<tr>\s*<th scope="row" class="compat-score-name"><a href="\.\.\/functions-rtdb-compat\/">[\s\S]*?<\/tr>/,
    )?.[0];
    expect(functionsRtdbRow).toBeDefined();
    expect(functionsRtdbRow).toContain('<span class="compat-score-pct">25%</span>');
    expect(functionsRtdbRow).toContain('1 of 4 triggers integrated');
    expect(functionsRtdbRow).not.toContain('Gathering metrics');
    expect(functionsRtdbRow).not.toContain('Total score TBD');

    const functionsHttpRow = markdown.match(
      /<tr>\s*<th scope="row" class="compat-score-name"><a href="\.\.\/functions-http-compat\/">[\s\S]*?<\/tr>/,
    )?.[0];
    expect(functionsHttpRow).toContain('Gathering metrics. Total score TBD.');

    const functionsCallableRow = markdown.match(
      /<tr>\s*<th scope="row" class="compat-score-name"><a href="\.\.\/functions-callable-compat\/">[\s\S]*?<\/tr>/,
    )?.[0];
    expect(functionsCallableRow).toContain('Gathering metrics. Total score TBD.');
  });

  it('keeps Overall scoped to the Firebase public API census', () => {
    const markdown = renderScoreboardMarkdown(model);
    const overallRow = markdown.match(
      /<tr class="compat-score-row--overall">[\s\S]*?<\/tr>/,
    )?.[0];

    expect(overallRow).toBeDefined();
    expect(overallRow).toContain('public API');
    expect(overallRow).not.toContain('rules-language constructs');
    expect(overallRow).not.toContain('triggers integrated');
  });
});
