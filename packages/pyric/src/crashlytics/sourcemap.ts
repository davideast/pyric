/**
 * Pure isomorphic Source Map v3 parser and position lookup (VLQ mappings,
 * indexed `sections`, and inline `data:` sourceMappingURL decoding).
 * Performs zero network fetches and zero native calls.
 */
import { decodeVlqSegment } from './vlq.js';

export interface SourceMapV3 {
  readonly version: number;
  readonly file?: string;
  readonly sourceRoot?: string;
  readonly sources: readonly (string | null)[];
  readonly sourcesContent?: readonly (string | null)[];
  readonly names?: readonly string[];
  readonly mappings: string;
}

export interface SourceMapSectionV3 {
  readonly offset: {
    readonly line: number;
    readonly column: number;
  };
  readonly map: SourceMapV3 | IndexedSourceMapV3;
}

export interface IndexedSourceMapV3 {
  readonly version: number;
  readonly file?: string;
  readonly sections: readonly SourceMapSectionV3[];
}

export interface DecodedMappingSegment {
  readonly genCol: number;
  readonly sourceIndex: number;
  readonly origLine: number;
  readonly origCol: number;
  readonly nameIndex: number;
}

export interface ParsedSourceMapSection {
  readonly offsetLine: number;
  readonly offsetCol: number;
  readonly map: ParsedSourceMap;
}

export interface ParsedSourceMap {
  readonly file: string | null;
  readonly sourceRoot: string;
  readonly sources: readonly string[];
  readonly names: readonly string[];
  readonly lines: readonly (readonly DecodedMappingSegment[])[];
  readonly sections?: readonly ParsedSourceMapSection[];
}

export interface SourceMapLocation {
  readonly source: string;
  readonly line: number;
  readonly column: number;
  readonly name: string | null;
}

const SOURCE_MAP_COMMENT_RE = /\/\/[#@]\s*sourceMappingURL\s*=\s*(data:[^\s'"]+)/gi;
const DATA_URL_RE = /^data:([^,;]*(?:;[^,;]*)*),(.*)$/is;
const BASE64_B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const MAX_SECTION_DEPTH = 4;

function decodeBase64ToBytes(rawBase64: string): Uint8Array | null {
  const cleaned = rawBase64.replace(/\s+/g, '');
  if (cleaned.length === 0) {
    return new Uint8Array(0);
  }
  if (typeof globalThis.atob === 'function') {
    try {
      const binary = globalThis.atob(cleaned);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      return bytes;
    } catch {
      return null;
    }
  }
  const output: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (ch === '=') {
      break;
    }
    const idx = BASE64_B64_CHARS.indexOf(ch);
    if (idx === -1) {
      return null;
    }
    buffer = (buffer << 6) | idx;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      output.push((buffer >>> bits) & 0xff);
    }
  }
  return new Uint8Array(output);
}

function decodeUtf8Bytes(bytes: Uint8Array): string | null {
  if (typeof TextDecoder === 'function') {
    try {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    } catch {
      return null;
    }
  }
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
}

/**
 * Extracts a JSON source-map payload from an inline `data:` URL or a JS bundle
 * containing a `//# sourceMappingURL=data:...` comment. Returns `null` for
 * external HTTP/file URLs (zero network or filesystem side effects).
 */
export function extractInlineSourceMap(input: string): string | null {
  if (typeof input !== 'string' || input.trim().length === 0) {
    return null;
  }
  let candidate = input.trim();
  if (!candidate.toLowerCase().startsWith('data:')) {
    let lastMatch: string | null = null;
    SOURCE_MAP_COMMENT_RE.lastIndex = 0;
    let match = SOURCE_MAP_COMMENT_RE.exec(candidate);
    while (match !== null) {
      lastMatch = match[1] ?? null;
      match = SOURCE_MAP_COMMENT_RE.exec(candidate);
    }
    if (lastMatch === null) {
      return null;
    }
    candidate = lastMatch;
  }
  const dataMatch = DATA_URL_RE.exec(candidate);
  if (dataMatch === null) {
    return null;
  }
  const meta = (dataMatch[1] ?? '').toLowerCase();
  const payload = dataMatch[2] ?? '';
  if (!meta.includes('application/json') && !meta.includes('application/octet-stream') && meta !== '') {
    return null;
  }
  const isBase64 = meta.split(';').some((part) => part.trim() === 'base64');
  if (isBase64) {
    const bytes = decodeBase64ToBytes(payload);
    return bytes === null ? null : decodeUtf8Bytes(bytes);
  }
  try {
    return decodeURIComponent(payload);
  } catch {
    return null;
  }
}

function decodeMappings(rawMappings: string): DecodedMappingSegment[][] | null {
  const lineStrings = rawMappings.split(';');
  const lines: DecodedMappingSegment[][] = new Array(lineStrings.length);
  let sourceIndex = 0;
  let origLine = 0;
  let origCol = 0;
  let nameIndex = 0;

  for (let lineIdx = 0; lineIdx < lineStrings.length; lineIdx += 1) {
    const rawLine = lineStrings[lineIdx]!;
    if (rawLine.length === 0) {
      lines[lineIdx] = [];
      continue;
    }
    const rawSegments = rawLine.split(',');
    const segments: DecodedMappingSegment[] = [];
    let genCol = 0;
    let needsSort = false;

    for (let segIdx = 0; segIdx < rawSegments.length; segIdx += 1) {
      const rawSeg = rawSegments[segIdx]!;
      if (rawSeg.length === 0) {
        continue;
      }
      const values = decodeVlqSegment(rawSeg);
      if (values === null) {
        return null;
      }
      if (values.length !== 1 && values.length !== 4 && values.length !== 5) {
        return null;
      }
      genCol += values[0]!;
      if (genCol < 0) {
        return null;
      }
      if (segments.length > 0 && genCol < segments[segments.length - 1]!.genCol) {
        needsSort = true;
      }
      if (values.length === 1) {
        segments.push({ genCol, sourceIndex: -1, origLine: -1, origCol: -1, nameIndex: -1 });
        continue;
      }
      sourceIndex += values[1]!;
      origLine += values[2]!;
      origCol += values[3]!;
      if (values.length === 5) {
        nameIndex += values[4]!;
      }
      segments.push({
        genCol,
        sourceIndex,
        origLine,
        origCol,
        nameIndex: values.length === 5 ? nameIndex : -1,
      });
    }

    if (needsSort) {
      segments.sort((a, b) => a.genCol - b.genCol);
    }
    lines[lineIdx] = segments;
  }
  return lines;
}

function parseSourceMapObject(raw: unknown, depth: number): ParsedSourceMap | null {
  if (depth > MAX_SECTION_DEPTH || typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (record.version !== 3) {
    return null;
  }
  const file = typeof record.file === 'string' && record.file.length > 0 ? record.file : null;
  if (Array.isArray(record.sections)) {
    const sections: ParsedSourceMapSection[] = [];
    for (const sec of record.sections) {
      if (typeof sec !== 'object' || sec === null) {
        return null;
      }
      const secRec = sec as Record<string, unknown>;
      const offset = secRec.offset as Record<string, unknown> | undefined;
      if (
        typeof offset !== 'object' ||
        offset === null ||
        typeof offset.line !== 'number' ||
        typeof offset.column !== 'number' ||
        offset.line < 0 ||
        offset.column < 0
      ) {
        return null;
      }
      const parsedChild = parseSourceMapObject(secRec.map, depth + 1);
      if (parsedChild === null) {
        return null;
      }
      sections.push({
        offsetLine: Math.floor(offset.line),
        offsetCol: Math.floor(offset.column),
        map: parsedChild,
      });
    }
    sections.sort((a, b) => a.offsetLine - b.offsetLine || a.offsetCol - b.offsetCol);
    return { file, sourceRoot: '', sources: [], names: [], lines: [], sections };
  }

  if (typeof record.mappings !== 'string' || !Array.isArray(record.sources)) {
    return null;
  }
  const lines = decodeMappings(record.mappings);
  if (lines === null) {
    return null;
  }
  const sourceRoot = typeof record.sourceRoot === 'string' ? record.sourceRoot : '';
  const sources = record.sources.map((item) => (typeof item === 'string' ? item : ''));
  const names = Array.isArray(record.names)
    ? record.names.map((item) => (typeof item === 'string' ? item : ''))
    : [];
  return { file, sourceRoot, sources, names, lines };
}

/** Parses a Source Map v3 JSON string, inline `data:` payload, or object into a lookup index. */
export function parseSourceMap(
  input: string | SourceMapV3 | IndexedSourceMapV3,
): ParsedSourceMap | null {
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.length === 0) {
      return null;
    }
    let jsonText = trimmed;
    if (!trimmed.startsWith('{')) {
      const extracted = extractInlineSourceMap(trimmed);
      if (extracted === null) {
        return null;
      }
      jsonText = extracted;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      return null;
    }
    return parseSourceMapObject(parsed, 0);
  }
  return parseSourceMapObject(input, 0);
}

function resolveSourcePath(sourceRoot: string, rawSource: string): string {
  if (!sourceRoot) {
    return rawSource;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawSource) || rawSource.startsWith('/')) {
    return rawSource;
  }
  const root = sourceRoot.endsWith('/') ? sourceRoot.slice(0, -1) : sourceRoot;
  const rel = rawSource.startsWith('/') ? rawSource.slice(1) : rawSource;
  return `${root}/${rel}`;
}

function findGreatestLowerBound(
  segments: readonly DecodedMappingSegment[],
  targetCol0: number,
): DecodedMappingSegment | null {
  let low = 0;
  let high = segments.length - 1;
  let best = -1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (segments[mid]!.genCol <= targetCol0) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best >= 0 ? segments[best]! : null;
}

/**
 * Looks up a 1-based generated `(line, column)` location in a parsed Source Map v3.
 * Returns `null` when no mapping exists for that position.
 */
export function lookupSourceMapPosition(
  map: ParsedSourceMap,
  generatedLine1: number,
  generatedColumn1: number,
): SourceMapLocation | null {
  if (!Number.isFinite(generatedLine1) || !Number.isFinite(generatedColumn1)) {
    return null;
  }
  const line0 = Math.floor(generatedLine1) - 1;
  const col0 = Math.max(0, Math.floor(generatedColumn1) - 1);
  if (line0 < 0) {
    return null;
  }

  if (map.sections !== undefined && map.sections.length > 0) {
    let matched: ParsedSourceMapSection | null = null;
    for (const sec of map.sections) {
      if (sec.offsetLine < line0 || (sec.offsetLine === line0 && sec.offsetCol <= col0)) {
        matched = sec;
      } else {
        break;
      }
    }
    if (matched === null) {
      return null;
    }
    const relLine1 = line0 - matched.offsetLine + 1;
    const relCol1 =
      line0 === matched.offsetLine ? col0 - matched.offsetCol + 1 : col0 + 1;
    return lookupSourceMapPosition(matched.map, relLine1, relCol1);
  }

  if (line0 >= map.lines.length) {
    return null;
  }
  const segments = map.lines[line0];
  if (segments === undefined || segments.length === 0) {
    return null;
  }
  const segment = findGreatestLowerBound(segments, col0);
  if (segment === null || segment.sourceIndex < 0 || segment.sourceIndex >= map.sources.length) {
    return null;
  }
  if (segment.origLine < 0 || segment.origCol < 0) {
    return null;
  }
  const rawSource = map.sources[segment.sourceIndex] ?? '';
  if (rawSource.length === 0) {
    return null;
  }
  const name =
    segment.nameIndex >= 0 && segment.nameIndex < map.names.length
      ? (map.names[segment.nameIndex] ?? null)
      : null;
  return {
    source: resolveSourcePath(map.sourceRoot, rawSource),
    line: segment.origLine + 1,
    column: segment.origCol + 1,
    name: name && name.length > 0 ? name : null,
  };
}
