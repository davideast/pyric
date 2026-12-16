/**
 * Pure isomorphic ProGuard / R8 `mapping.txt` parser and stack-frame lookup
 * adapter for Android / Kotlin Crashlytics stack traces.
 */

export interface ProguardMethodMapping {
  readonly originalClass: string | null;
  readonly originalMethod: string;
  readonly obfuscatedMethod: string;
  readonly obfStartLine: number | null;
  readonly obfEndLine: number | null;
  readonly origStartLine: number | null;
  readonly origEndLine: number | null;
}

export interface ProguardClassMapping {
  readonly originalClass: string;
  readonly obfuscatedClass: string;
  readonly methodsByObfuscatedName: ReadonlyMap<string, readonly ProguardMethodMapping[]>;
}

export interface ParsedProguardMapping {
  readonly classesByObfuscatedName: ReadonlyMap<string, ProguardClassMapping>;
}

export interface ProguardFrameLookupResult {
  readonly originalClass: string;
  readonly originalMethod: string;
  readonly originalLine: number | null;
  readonly deobfuscated: boolean;
}

const CLASS_HEADER_RE = /^([^\s#].*?)\s+->\s+([^\s:]+):\s*$/;
const METHOD_LINE_RE =
  /^(?:(\d+):(\d+):)?([^\s]+)\s+([^\s(]+)\([^)]*\)(?::(\d+)(?::(\d+))?)?\s+->\s+([^\s]+)\s*$/;

interface MutableClassBuilder {
  readonly originalClass: string;
  readonly obfuscatedClass: string;
  readonly methods: Map<string, ProguardMethodMapping[]>;
}

function parseOptionalLine(raw: string | undefined): number | null {
  if (raw === undefined) {
    return null;
  }
  const num = Number.parseInt(raw, 10);
  return Number.isSafeInteger(num) && num >= 0 ? num : null;
}

function parseMethodLine(trimmed: string): ProguardMethodMapping | null {
  const match = METHOD_LINE_RE.exec(trimmed);
  if (match === null) {
    return null;
  }
  const obfStartLine = parseOptionalLine(match[1]);
  const obfEndLine = parseOptionalLine(match[2]);
  const rawQualifiedMethod = match[4] ?? '';
  const origStartLine = parseOptionalLine(match[5]);
  const origEndLine = parseOptionalLine(match[6]);
  const obfuscatedMethod = match[7] ?? '';
  if (rawQualifiedMethod.length === 0 || obfuscatedMethod.length === 0) {
    return null;
  }
  const lastDot = rawQualifiedMethod.lastIndexOf('.');
  const originalClass = lastDot > 0 ? rawQualifiedMethod.slice(0, lastDot) : null;
  const originalMethod =
    lastDot > 0 ? rawQualifiedMethod.slice(lastDot + 1) : rawQualifiedMethod;
  return {
    originalClass,
    originalMethod,
    obfuscatedMethod,
    obfStartLine,
    obfEndLine,
    origStartLine,
    origEndLine,
  };
}

/**
 * Parses a ProGuard / R8 `mapping.txt` string into a class + method lookup table.
 * Returns `null` when no valid class headers are present.
 */
export function parseProguardMapping(mappingText: string): ParsedProguardMapping | null {
  if (typeof mappingText !== 'string' || mappingText.trim().length === 0) {
    return null;
  }
  const builders = new Map<string, MutableClassBuilder>();
  let current: MutableClassBuilder | null = null;
  const lines = mappingText.split(/\r?\n/);

  for (const rawLine of lines) {
    if (rawLine.trim().length === 0) {
      continue;
    }
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('#')) {
      continue;
    }
    const isIndented = rawLine.startsWith(' ') || rawLine.startsWith('\t');
    if (!isIndented) {
      const headerMatch = CLASS_HEADER_RE.exec(trimmed);
      if (headerMatch !== null) {
        const originalClass = headerMatch[1]!.trim();
        const obfuscatedClass = headerMatch[2]!.trim();
        current = builders.get(obfuscatedClass) ?? {
          originalClass,
          obfuscatedClass,
          methods: new Map<string, ProguardMethodMapping[]>(),
        };
        builders.set(obfuscatedClass, current);
      } else {
        current = null;
      }
      continue;
    }

    if (current === null || !trimmed.includes('(')) {
      continue;
    }
    const method = parseMethodLine(trimmed);
    if (method === null) {
      continue;
    }
    const bucket = current.methods.get(method.obfuscatedMethod);
    if (bucket !== undefined) {
      bucket.push(method);
    } else {
      current.methods.set(method.obfuscatedMethod, [method]);
    }
  }

  if (builders.size === 0) {
    return null;
  }
  const classesByObfuscatedName = new Map<string, ProguardClassMapping>();
  for (const [obfName, builder] of builders.entries()) {
    classesByObfuscatedName.set(obfName, {
      originalClass: builder.originalClass,
      obfuscatedClass: builder.obfuscatedClass,
      methodsByObfuscatedName: builder.methods,
    });
  }
  return { classesByObfuscatedName };
}

function selectBestMethod(
  candidates: readonly ProguardMethodMapping[],
  lineNumber: number | undefined,
): ProguardMethodMapping {
  if (lineNumber !== undefined) {
    for (const candidate of candidates) {
      if (
        candidate.obfStartLine !== null &&
        candidate.obfEndLine !== null &&
        lineNumber >= candidate.obfStartLine &&
        lineNumber <= candidate.obfEndLine
      ) {
        return candidate;
      }
    }
  }
  return candidates[0]!;
}

function resolveOriginalLine(
  method: ProguardMethodMapping,
  lineNumber: number | undefined,
): number | null {
  if (lineNumber === undefined) {
    return method.origStartLine;
  }
  if (
    method.obfStartLine !== null &&
    method.origStartLine !== null &&
    lineNumber >= method.obfStartLine
  ) {
    const mapped = method.origStartLine + (lineNumber - method.obfStartLine);
    if (method.origEndLine !== null && mapped > method.origEndLine) {
      return method.origEndLine;
    }
    return mapped;
  }
  if (method.origStartLine !== null && (method.origEndLine === null || method.origEndLine === method.origStartLine)) {
    return method.origStartLine;
  }
  return lineNumber;
}

/** Deobfuscates an obfuscated JVM class, method, and optional line number using a parsed mapping. */
export function lookupProguardFrame(
  mapping: ParsedProguardMapping,
  obfuscatedClass: string,
  obfuscatedMethod?: string,
  lineNumber?: number,
): ProguardFrameLookupResult | null {
  const classEntry = mapping.classesByObfuscatedName.get(obfuscatedClass);
  if (classEntry === undefined) {
    return null;
  }
  if (obfuscatedMethod === undefined || obfuscatedMethod.length === 0) {
    return {
      originalClass: classEntry.originalClass,
      originalMethod: '',
      originalLine: lineNumber ?? null,
      deobfuscated: classEntry.originalClass !== obfuscatedClass,
    };
  }
  const candidates = classEntry.methodsByObfuscatedName.get(obfuscatedMethod);
  if (candidates === undefined || candidates.length === 0) {
    return {
      originalClass: classEntry.originalClass,
      originalMethod: obfuscatedMethod,
      originalLine: lineNumber ?? null,
      deobfuscated: classEntry.originalClass !== obfuscatedClass,
    };
  }
  const selected = selectBestMethod(candidates, lineNumber);
  const resolvedClass = selected.originalClass ?? classEntry.originalClass;
  const originalLine = resolveOriginalLine(selected, lineNumber);
  return {
    originalClass: resolvedClass,
    originalMethod: selected.originalMethod,
    originalLine,
    deobfuscated:
      resolvedClass !== obfuscatedClass ||
      selected.originalMethod !== obfuscatedMethod ||
      originalLine !== (lineNumber ?? null),
  };
}
