/**
 * Pure isomorphic Crashlytics stack-trace symbolicator combining Source Map v3
 * (VLQ + inline `data:` URLs), ProGuard/R8 `mapping.txt`, and dSYM symbol-map
 * adapters. Performs zero network fetches and zero native calls.
 */
import { lookupDsymAddress, parseDsymMap, type DsymMapInput, type ParsedDsymMap } from './dsym.js';
import {
  lookupProguardFrame,
  parseProguardMapping,
  type ParsedProguardMapping,
} from './proguard.js';
import {
  extractInlineSourceMap,
  lookupSourceMapPosition,
  parseSourceMap,
  type IndexedSourceMapV3,
  type ParsedSourceMap,
  type SourceMapV3,
} from './sourcemap.js';
import { parseRawStackFrame } from './stack-frames.js';
import type {
  CrashlyticsReport,
  CrashlyticsSymbolicatedFrame,
  CrashlyticsSymbolicatedStack,
} from './types.js';

export interface CrashlyticsSymbolMapsInput {
  readonly sourceMap?: string | SourceMapV3 | IndexedSourceMapV3;
  readonly sourceMaps?: Readonly<Record<string, string | SourceMapV3 | IndexedSourceMapV3>>;
  readonly proguardMapping?: string;
  readonly dsymMap?: string | DsymMapInput;
}

const MISSING_STACK_SENTINEL = 'no stack trace available';

interface CompiledSymbolMaps {
  readonly defaultSourceMap: ParsedSourceMap | null;
  readonly sourceMapsByKey: ReadonlyMap<string, ParsedSourceMap>;
  readonly proguard: ParsedProguardMapping | null;
  readonly dsym: ParsedDsymMap | null;
  readonly warnings: string[];
}

function stripQueryAndHash(file: string): string {
  const q = file.indexOf('?');
  const h = file.indexOf('#');
  let end = file.length;
  if (q !== -1 && q < end) end = q;
  if (h !== -1 && h < end) end = h;
  return file.slice(0, end);
}

function normalizeLookupKeys(rawKey: string): string[] {
  const cleaned = stripQueryAndHash(rawKey.trim()).replace(/\\/g, '/');
  if (cleaned.length === 0) {
    return [];
  }
  const keys = new Set<string>([rawKey.trim(), cleaned]);
  try {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(cleaned)) {
      const parsed = new URL(cleaned);
      keys.add(parsed.pathname);
      keys.add(parsed.pathname.replace(/^\/+/, ''));
    }
  } catch {
    // Ignore non-URL strings.
  }
  const noLeadingSlash = cleaned.replace(/^\/+/, '');
  if (noLeadingSlash.length > 0) {
    keys.add(noLeadingSlash);
  }
  const lastSlash = cleaned.lastIndexOf('/');
  if (lastSlash !== -1 && lastSlash + 1 < cleaned.length) {
    keys.add(cleaned.slice(lastSlash + 1));
  }
  return [...keys];
}

function compileSymbolMaps(
  maps: CrashlyticsSymbolMapsInput | undefined,
  inlineFromStack: string | null,
): CompiledSymbolMaps {
  const warnings: string[] = [];
  let defaultSourceMap: ParsedSourceMap | null = null;
  const sourceMapsByKey = new Map<string, ParsedSourceMap>();

  if (maps?.sourceMap !== undefined) {
    const parsed = parseSourceMap(maps.sourceMap);
    if (parsed === null) {
      warnings.push('Ignored malformed sourceMap input.');
    } else {
      defaultSourceMap = parsed;
    }
  } else if (inlineFromStack !== null) {
    const parsed = parseSourceMap(inlineFromStack);
    if (parsed === null) {
      warnings.push('Ignored malformed inline sourceMappingURL.');
    } else {
      defaultSourceMap = parsed;
    }
  }

  if (maps?.sourceMaps !== undefined) {
    for (const [key, value] of Object.entries(maps.sourceMaps)) {
      const parsed = parseSourceMap(value);
      if (parsed === null) {
        warnings.push(`Ignored malformed sourceMaps entry '${key}'.`);
        continue;
      }
      for (const candidate of normalizeLookupKeys(key)) {
        if (!sourceMapsByKey.has(candidate)) {
          sourceMapsByKey.set(candidate, parsed);
        }
      }
      if (defaultSourceMap === null && Object.keys(maps.sourceMaps).length === 1) {
        defaultSourceMap = parsed;
      }
    }
  }

  let proguard: ParsedProguardMapping | null = null;
  if (typeof maps?.proguardMapping === 'string' && maps.proguardMapping.trim().length > 0) {
    proguard = parseProguardMapping(maps.proguardMapping);
    if (proguard === null) {
      warnings.push('Ignored malformed or empty ProGuard mapping.txt input.');
    }
  }

  let dsym: ParsedDsymMap | null = null;
  if (maps?.dsymMap !== undefined) {
    const isEmptyString =
      typeof maps.dsymMap === 'string' && maps.dsymMap.trim().length === 0;
    if (!isEmptyString) {
      dsym = parseDsymMap(maps.dsymMap);
      if (dsym === null) {
        warnings.push('Ignored malformed or empty dSYM symbol map input.');
      }
    }
  }

  return { defaultSourceMap, sourceMapsByKey, proguard, dsym, warnings };
}

function findSourceMapForFile(
  compiled: CompiledSymbolMaps,
  generatedFile: string,
): ParsedSourceMap | null {
  for (const key of normalizeLookupKeys(generatedFile)) {
    const found = compiled.sourceMapsByKey.get(key);
    if (found !== undefined) {
      return found;
    }
  }
  return compiled.defaultSourceMap;
}

function makeRawFrame(
  raw: string,
  extra: Partial<CrashlyticsSymbolicatedFrame> = {},
): CrashlyticsSymbolicatedFrame {
  return {
    raw,
    symbolicated: false,
    kind: 'raw',
    formatted: raw,
    generatedFile: null,
    generatedLine: null,
    generatedColumn: null,
    originalFile: null,
    originalLine: null,
    originalColumn: null,
    originalSymbol: null,
    obfuscatedClass: null,
    obfuscatedMethod: null,
    address: null,
    ...extra,
  };
}

function symbolicateJsFrame(
  raw: string,
  indent: string,
  genSymbol: string | null,
  genFile: string,
  genLine: number,
  genCol: number,
  compiled: CompiledSymbolMaps,
): CrashlyticsSymbolicatedFrame {
  const map = findSourceMapForFile(compiled, genFile);
  const loc = map !== null ? lookupSourceMapPosition(map, genLine, genCol) : null;
  if (loc === null) {
    return makeRawFrame(raw, { generatedFile: genFile, generatedLine: genLine, generatedColumn: genCol });
  }
  const resolvedSymbol = loc.name ?? genSymbol;
  const formatted =
    resolvedSymbol && resolvedSymbol.length > 0
      ? `${indent}at ${resolvedSymbol} (${loc.source}:${loc.line}:${loc.column})`
      : `${indent}at ${loc.source}:${loc.line}:${loc.column}`;
  return makeRawFrame(raw, {
    symbolicated: true,
    kind: 'sourcemap',
    formatted,
    generatedFile: genFile,
    generatedLine: genLine,
    generatedColumn: genCol,
    originalFile: loc.source,
    originalLine: loc.line,
    originalColumn: loc.column,
    originalSymbol: resolvedSymbol,
  });
}

function symbolicateJvmFrame(
  raw: string,
  indent: string,
  obfClass: string,
  obfMethod: string,
  locationPart: string,
  compiled: CompiledSymbolMaps,
): CrashlyticsSymbolicatedFrame | null {
  if (compiled.proguard === null) {
    return null;
  }
  const colonIdx = locationPart.lastIndexOf(':');
  let sourcePart = locationPart;
  let lineNum: number | undefined;
  if (colonIdx !== -1) {
    const maybeLine = Number.parseInt(locationPart.slice(colonIdx + 1), 10);
    if (Number.isSafeInteger(maybeLine) && maybeLine >= 0) {
      lineNum = maybeLine;
      sourcePart = locationPart.slice(0, colonIdx);
    }
  }
  const resolved = lookupProguardFrame(compiled.proguard, obfClass, obfMethod, lineNum);
  if (resolved === null || !resolved.deobfuscated) {
    return null;
  }
  const isUnknownFile =
    sourcePart.length === 0 ||
    sourcePart.toLowerCase() === 'unknown source' ||
    sourcePart.toLowerCase() === 'sourcefile';
  const fileLabel = isUnknownFile ? resolved.originalClass : sourcePart;
  const lineSuffix = resolved.originalLine !== null ? `:${resolved.originalLine}` : '';
  const qualifiedMethod = `${resolved.originalClass}.${resolved.originalMethod}`;
  return makeRawFrame(raw, {
    symbolicated: true,
    kind: 'proguard',
    formatted: `${indent}at ${qualifiedMethod}(${fileLabel}${lineSuffix})`,
    generatedFile: sourcePart.length > 0 ? sourcePart : null,
    generatedLine: lineNum ?? null,
    originalFile: fileLabel,
    originalLine: resolved.originalLine,
    originalSymbol: qualifiedMethod,
    obfuscatedClass: obfClass,
    obfuscatedMethod: obfMethod,
  });
}

function symbolicateDsymFrame(
  raw: string,
  indent: string,
  address: string,
  binary: string | undefined,
  compiled: CompiledSymbolMaps,
): CrashlyticsSymbolicatedFrame | null {
  if (compiled.dsym === null) {
    return null;
  }
  const resolved = lookupDsymAddress(compiled.dsym, address, { binary });
  if (resolved === null) {
    return null;
  }
  let location = `[${resolved.address}]`;
  if (resolved.file !== null) {
    location =
      resolved.line !== null ? `(${resolved.file}:${resolved.line})` : `(${resolved.file})`;
  }
  return makeRawFrame(raw, {
    symbolicated: true,
    kind: 'dsym',
    formatted: `${indent}at ${resolved.symbol} ${location}`,
    generatedFile: resolved.binary,
    originalFile: resolved.file,
    originalLine: resolved.line,
    originalColumn: resolved.column,
    originalSymbol: resolved.symbol,
    address: resolved.address,
  });
}

function processStackLine(
  line: string,
  compiled: CompiledSymbolMaps,
): { readonly isFrame: boolean; readonly frame?: CrashlyticsSymbolicatedFrame; readonly lineText: string } {
  const parsed = parseRawStackFrame(line);
  if (parsed === null) {
    return { isFrame: false, lineText: line };
  }
  if (parsed.kind === 'js') {
    const frame = symbolicateJsFrame(
      line,
      parsed.indent,
      parsed.symbol,
      parsed.file,
      parsed.line,
      parsed.column,
      compiled,
    );
    return { isFrame: true, frame, lineText: frame.formatted };
  }
  if (parsed.kind === 'jvm') {
    const frame =
      symbolicateJvmFrame(
        line,
        parsed.indent,
        parsed.obfuscatedClass,
        parsed.obfuscatedMethod,
        parsed.locationPart,
        compiled,
      ) ?? makeRawFrame(line);
    return { isFrame: true, frame, lineText: frame.formatted };
  }
  const frame =
    symbolicateDsymFrame(line, parsed.indent, parsed.address, parsed.binary, compiled) ?? {
      ...makeRawFrame(line),
      address: parsed.address,
    };
  return { isFrame: true, frame, lineText: frame.formatted };
}

/** True when `maps` carries at least one non-empty symbolication input. */
export function hasCrashlyticsSymbolMaps(
  maps: CrashlyticsSymbolMapsInput | undefined,
): boolean {
  if (maps === undefined) {
    return false;
  }
  if (maps.sourceMap !== undefined) {
    if (typeof maps.sourceMap !== 'string' || maps.sourceMap.trim().length > 0) {
      return true;
    }
  }
  if (maps.sourceMaps !== undefined && Object.keys(maps.sourceMaps).length > 0) {
    return true;
  }
  if (typeof maps.proguardMapping === 'string' && maps.proguardMapping.trim().length > 0) {
    return true;
  }
  if (maps.dsymMap !== undefined) {
    if (typeof maps.dsymMap !== 'string' || maps.dsymMap.trim().length > 0) {
      return true;
    }
  }
  return false;
}

/** Merges base app-registered symbol maps with per-call override maps (overrides win). */
export function mergeCrashlyticsSymbolMaps(
  base: CrashlyticsSymbolMapsInput | undefined,
  override: CrashlyticsSymbolMapsInput | undefined,
): CrashlyticsSymbolMapsInput | undefined {
  if (!hasCrashlyticsSymbolMaps(base)) {
    return hasCrashlyticsSymbolMaps(override) ? override : undefined;
  }
  if (!hasCrashlyticsSymbolMaps(override)) {
    return base;
  }
  return {
    sourceMap: override!.sourceMap ?? base!.sourceMap,
    sourceMaps:
      base!.sourceMaps || override!.sourceMaps
        ? { ...base!.sourceMaps, ...override!.sourceMaps }
        : undefined,
    proguardMapping: override!.proguardMapping ?? base!.proguardMapping,
    dsymMap: override!.dsymMap ?? base!.dsymMap,
  };
}

/**
 * Symbolicates a Crashlytics stack trace using Source Map v3, ProGuard, and/or
 * dSYM symbol maps. Returns `null` when `stack` is empty or the sentinel.
 */
export function symbolicateCrashlyticsStack(
  stack: string | null | undefined,
  maps?: CrashlyticsSymbolMapsInput,
): CrashlyticsSymbolicatedStack | null {
  if (typeof stack !== 'string') {
    return null;
  }
  const trimmed = stack.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === MISSING_STACK_SENTINEL) {
    return null;
  }
  const inlineFromStack = extractInlineSourceMap(stack);
  if (!hasCrashlyticsSymbolMaps(maps) && inlineFromStack === null) {
    return null;
  }

  const compiled = compileSymbolMaps(maps, inlineFromStack);
  const rawLines = stack.split(/\r?\n/);
  const outputLines: string[] = [];
  const frames: CrashlyticsSymbolicatedFrame[] = [];
  let resolvedCount = 0;

  for (const line of rawLines) {
    if (
      line.trimStart().startsWith('//# sourceMappingURL=data:') ||
      line.trimStart().startsWith('//@ sourceMappingURL=data:')
    ) {
      continue;
    }
    const processed = processStackLine(line, compiled);
    outputLines.push(processed.lineText);
    if (processed.isFrame && processed.frame !== undefined) {
      frames.push(processed.frame);
      if (processed.frame.symbolicated) {
        resolvedCount += 1;
      }
    }
  }

  return {
    symbolicated: resolvedCount > 0,
    formattedStack: outputLines.join('\n'),
    resolvedCount,
    totalFrames: frames.length,
    frames,
    warnings: compiled.warnings,
  };
}

/** Returns a shallow copy of `report` annotated with `symbolicatedStack` when applicable. */
export function symbolicateCrashlyticsReport(
  report: CrashlyticsReport,
  maps?: CrashlyticsSymbolMapsInput,
): CrashlyticsReport {
  const result = symbolicateCrashlyticsStack(report.stack, maps);
  if (result === null || (!result.symbolicated && result.warnings.length === 0)) {
    return report;
  }
  return {
    ...report,
    symbolicatedStack: result,
  };
}
