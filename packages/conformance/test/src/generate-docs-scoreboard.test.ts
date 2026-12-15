import { beforeAll, describe, expect, it } from 'bun:test';
import { deriveConformanceModel, type ConformanceModel } from '../../src/conformance-model.ts';
import { renderScoreboardMarkdown } from '../../src/generate-docs.ts';
import { readCommittedScorecardSummary } from '../../src/rules-scorecard-baseline.ts';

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
    const firestore = readCommittedScorecardSummary('firestore').score;
    const storage = readCommittedScorecardSummary('storage').score;
    const rtdb = readCommittedScorecardSummary('rtdb').score;
    expect(rulesRow).toContain(`<span class="compat-score-pct">${firestore.percent}%</span>`);
    expect(rulesRow).toContain(`${firestore.numerator} of ${firestore.denominator} rules-language constructs verified`);
    expect(rulesRow).toContain(`<span class="compat-score-pct">${storage.percent}%</span>`);
    expect(rulesRow).toContain(`${storage.numerator} of ${storage.denominator} rules-language constructs verified`);
    expect(rulesRow).toContain(`<span class="compat-score-pct">${rtdb.percent}%</span>`);
    expect(rulesRow).toContain(`${rtdb.numerator} of ${rtdb.denominator} rules-language constructs verified`);
    expect(rulesRow).not.toContain('Gathering metrics');
  });

  it('keeps Overall scoped to the Firebase public API census', () => {
    const markdown = renderScoreboardMarkdown(model);
    const overallRow = markdown.match(
      /<tr class="compat-score-row--overall">[\s\S]*?<\/tr>/,
    )?.[0];

    expect(overallRow).toBeDefined();
    expect(overallRow).toContain('public API');
    expect(overallRow).not.toContain('rules-language constructs');
  });
});
