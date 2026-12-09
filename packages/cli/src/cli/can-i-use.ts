import { createRequire } from 'node:module';
import type { ParsedArgs } from './parse-args.js';
import type { CanIUseResult, BrowserFeatureSupport } from '../conformance/browser.js';
import type { FeatureSupport } from '../conformance/index.js';

function validateCanIUseArgs(parsed: ParsedArgs): { feature: string; wantJson: boolean } | number {
  for (const [flag, value] of parsed.flags) {
    const validJsonValue = flag === 'json' && (value === true || value === 'true' || value === 'false');
    if (!validJsonValue) {
      const rendered = value === true ? `--${flag}` : `--${flag}=${String(value)}`;
      process.stderr.write(`pyric can-i-use: unknown option '${rendered}'\n`);
      return 1;
    }
  }
  const feature = parsed.positional.join(' ');
  if (!feature.trim()) {
    process.stderr.write('pyric can-i-use: provide a developer feature name\n');
    return 1;
  }
  const jsonFlag = parsed.flags.get('json');
  return { feature, wantJson: jsonFlag === true || jsonFlag === 'true' };
}

function writeCanIUseOutput(
  feature: string,
  wantJson: boolean,
  result: CanIUseResult<BrowserFeatureSupport> | CanIUseResult<FeatureSupport>,
): number {
  if (wantJson) {
    process.stdout.write(JSON.stringify(result) + '\n');
    return result.match === 'exact' ? 0 : 1;
  }
  if (result.match === 'none') {
    process.stdout.write(`No conformance feature matched "${feature}".\n`);
    return 1;
  }
  if (result.match === 'suggestions') {
    process.stdout.write(`No exact conformance feature matched "${feature}". Did you mean:\n`);
    for (const support of result.supports) process.stdout.write(`  ${support.surface}/${support.feature}\n`);
    return 1;
  }
  if (result.match === 'ambiguous') {
    process.stdout.write(`"${feature}" matches more than one surface:\n`);
  }
  for (const support of result.supports) {
    process.stdout.write(
      `${support.feature} (${support.surface})\n` +
        `  availability: ${support.availability}\n` +
        `  fidelity: ${support.fidelity}\n` +
        `  assurance: ${support.assurance}\n` +
        `  evidence: ${support.evidenceSlug}\n` +
        `  ${support.summary}\n`,
    );
    for (const caveat of support.caveats) process.stdout.write(`  caveat: ${caveat}\n`);
  }
  return result.match === 'exact' ? 0 : 1;
}

/** Query feature support asynchronously, loading the compact browser projection
 * for human-readable output and the full Node projection only for `--json`. */
export async function runCanIUseAsync(parsed: ParsedArgs): Promise<number> {
  const checked = validateCanIUseArgs(parsed);
  if (typeof checked === 'number') return checked;
  const { feature, wantJson } = checked;
  const mod = wantJson
    ? await import('../conformance/index.js')
    : await import('../conformance/browser.js');
  return writeCanIUseOutput(feature, wantJson, mod.canIUse(feature));
}

/** Synchronous compatibility entrypoint for callers/tests that invoke `runCanIUse` directly. */
export function runCanIUse(parsed: ParsedArgs): number {
  const checked = validateCanIUseArgs(parsed);
  if (typeof checked === 'number') return checked;
  const { feature, wantJson } = checked;
  const req = createRequire(import.meta.url);
  const mod = (wantJson ? req('../conformance/index.js') : req('../conformance/browser.js')) as {
    canIUse: (q: string) => CanIUseResult<BrowserFeatureSupport> | CanIUseResult<FeatureSupport>;
  };
  return writeCanIUseOutput(feature, wantJson, mod.canIUse(feature));
}
