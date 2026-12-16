/**
 * Pure client-side symbol-map detection and stack symbolication helpers for
 * Studio's Crashlytics report detail UI (zero network fetches).
 */
import {
  parseDsymMap,
  parseProguardMapping,
  parseSourceMap,
  symbolicateCrashlyticsStack,
  type CrashlyticsSymbolMapsInput,
  type CrashlyticsSymbolicatedStack,
} from 'pyric/crashlytics/internal';
import type { CrashlyticsReport } from './crashlytics-client.js';

export interface LoadedSymbolMap {
  readonly fileName: string;
  readonly maps: CrashlyticsSymbolMapsInput;
}

/** Auto-detects Source Map v3, ProGuard `mapping.txt`, or dSYM symbol-map text. */
export function detectSymbolMapInput(
  fileName: string,
  content: string,
): CrashlyticsSymbolMapsInput {
  if (parseSourceMap(content) !== null) {
    return { sourceMap: content };
  }
  if (parseProguardMapping(content) !== null) {
    return { proguardMapping: content };
  }
  if (parseDsymMap(content) !== null) {
    return { dsymMap: content };
  }
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.txt')) {
    return { proguardMapping: content };
  }
  if (lower.endsWith('.dsym') || lower.endsWith('.sym')) {
    return { dsymMap: content };
  }
  return { sourceMap: content };
}

/** Resolves the effective symbolication state for one Crashlytics report detail row. */
export function resolveReportSymbolication(
  report: CrashlyticsReport,
  realStack: string | null,
  loadedMap: LoadedSymbolMap | null,
): CrashlyticsSymbolicatedStack | null {
  if (realStack === null) {
    return null;
  }
  if (loadedMap !== null) {
    return symbolicateCrashlyticsStack(realStack, loadedMap.maps);
  }
  if (report.symbolicatedStack !== undefined) {
    return report.symbolicatedStack;
  }
  return symbolicateCrashlyticsStack(realStack);
}
