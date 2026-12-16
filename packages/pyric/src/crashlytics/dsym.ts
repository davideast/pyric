/**
 * Pure isomorphic dSYM symbol-map adapter for Apple / iOS / Swift Crashlytics
 * stack frames. Supports structured JSON symbol tables and text `atos` / `nm`
 * symbol tables with zero native dependencies or subprocess calls.
 */

export interface DsymSymbolRecordInput {
  readonly address?: string | number;
  readonly startAddress?: string | number;
  readonly start?: string | number;
  readonly endAddress?: string | number;
  readonly end?: string | number;
  readonly size?: string | number;
  readonly symbol?: string;
  readonly name?: string;
  readonly function?: string;
  readonly file?: string;
  readonly fileName?: string;
  readonly line?: number;
  readonly lineNumber?: number;
  readonly column?: number;
  readonly binary?: string;
}

export interface DsymMapInput {
  readonly arch?: string;
  readonly uuid?: string;
  readonly binary?: string;
  readonly loadAddress?: string | number;
  readonly slide?: string | number;
  readonly symbols?: readonly DsymSymbolRecordInput[];
  readonly images?: readonly {
    readonly binary?: string;
    readonly arch?: string;
    readonly uuid?: string;
    readonly loadAddress?: string | number;
    readonly slide?: string | number;
    readonly symbols?: readonly DsymSymbolRecordInput[];
  }[];
}

export interface DsymSymbolEntry {
  readonly startAddress: bigint;
  readonly endAddress: bigint | null;
  readonly size: bigint | null;
  readonly symbol: string;
  readonly file: string | null;
  readonly line: number | null;
  readonly column: number | null;
  readonly binary: string | null;
}

export interface ParsedDsymMap {
  readonly arch: string | null;
  readonly uuid: string | null;
  readonly binary: string | null;
  readonly loadAddress: bigint | null;
  readonly slide: bigint;
  readonly entries: readonly DsymSymbolEntry[];
}

export interface DsymLookupResult {
  readonly address: string;
  readonly symbol: string;
  readonly file: string | null;
  readonly line: number | null;
  readonly column: number | null;
  readonly binary: string | null;
  readonly offset: number;
}

const HEX_ADDRESS_RE = /^(?:0x)?([0-9a-fA-F]+)$/;
const TEXT_RANGE_RE =
  /^(0x[0-9a-fA-F]+|[0-9a-fA-F]{6,})\s*(?:-\s*(0x[0-9a-fA-F]+|[0-9a-fA-F]{6,}))?\s+(.+?)(?:\s+\(([^():]+):(\d+)(?::(\d+))?\))?\s*$/;
const NM_LINE_RE = /^([0-9a-fA-F]{6,})\s+[A-Za-z]\s+(\S.*)$/;

/** Parses a hex or numeric address into a non-negative `bigint`. */
export function parseDsymAddress(raw: string | number | bigint | undefined | null): bigint | null {
  if (typeof raw === 'bigint') {
    return raw >= 0n ? raw : null;
  }
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      return null;
    }
    return BigInt(raw);
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  const match = HEX_ADDRESS_RE.exec(trimmed);
  if (match === null) {
    return null;
  }
  try {
    return BigInt(`0x${match[1]!}`);
  } catch {
    return null;
  }
}

export function formatDsymHexAddress(address: bigint): string {
  return `0x${address.toString(16)}`;
}

function normalizeEntry(
  item: DsymSymbolRecordInput,
  fallbackBinary: string | null,
): DsymSymbolEntry | null {
  const startAddress =
    parseDsymAddress(item.startAddress) ??
    parseDsymAddress(item.address) ??
    parseDsymAddress(item.start);
  if (startAddress === null) {
    return null;
  }
  const rawSym = item.symbol ?? item.name ?? item.function;
  if (typeof rawSym !== 'string' || rawSym.trim().length === 0) {
    return null;
  }
  const endAddress = parseDsymAddress(item.endAddress) ?? parseDsymAddress(item.end);
  const size = parseDsymAddress(item.size);
  const file =
    typeof item.file === 'string' && item.file.trim().length > 0
      ? item.file.trim()
      : typeof item.fileName === 'string' && item.fileName.trim().length > 0
        ? item.fileName.trim()
        : null;
  const rawLine = item.line ?? item.lineNumber;
  const line =
    typeof rawLine === 'number' && Number.isSafeInteger(rawLine) && rawLine >= 0
      ? rawLine
      : null;
  const column =
    typeof item.column === 'number' && Number.isSafeInteger(item.column) && item.column >= 0
      ? item.column
      : null;
  const binary =
    typeof item.binary === 'string' && item.binary.trim().length > 0
      ? item.binary.trim()
      : fallbackBinary;
  return {
    startAddress,
    endAddress,
    size,
    symbol: rawSym.trim(),
    file,
    line,
    column,
    binary,
  };
}

function parseDsymTextLines(text: string): ParsedDsymMap | null {
  const entries: DsymSymbolEntry[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed.startsWith('//')) {
      continue;
    }
    const nmMatch = NM_LINE_RE.exec(trimmed);
    if (nmMatch !== null) {
      const startAddress = parseDsymAddress(nmMatch[1]);
      if (startAddress !== null) {
        entries.push({
          startAddress,
          endAddress: null,
          size: null,
          symbol: nmMatch[2]!.trim(),
          file: null,
          line: null,
          column: null,
          binary: null,
        });
      }
      continue;
    }
    const match = TEXT_RANGE_RE.exec(trimmed);
    if (match === null) {
      continue;
    }
    const startAddress = parseDsymAddress(match[1]);
    if (startAddress === null) {
      continue;
    }
    const endAddress = parseDsymAddress(match[2]);
    const symbol = match[3]!.trim();
    const file = match[4] ? match[4].trim() : null;
    const line = match[5] ? Number.parseInt(match[5], 10) : null;
    const column = match[6] ? Number.parseInt(match[6], 10) : null;
    if (symbol.length === 0) {
      continue;
    }
    entries.push({
      startAddress,
      endAddress,
      size: null,
      symbol,
      file,
      line: line !== null && Number.isSafeInteger(line) ? line : null,
      column: column !== null && Number.isSafeInteger(column) ? column : null,
      binary: null,
    });
  }
  if (entries.length === 0) {
    return null;
  }
  entries.sort((a, b) => (a.startAddress < b.startAddress ? -1 : a.startAddress > b.startAddress ? 1 : 0));
  return { arch: null, uuid: null, binary: null, loadAddress: null, slide: 0n, entries };
}

function parseDsymObject(raw: unknown): ParsedDsymMap | null {
  if (Array.isArray(raw)) {
    const entries: DsymSymbolEntry[] = [];
    for (const item of raw) {
      if (typeof item === 'object' && item !== null) {
        const entry = normalizeEntry(item as DsymSymbolRecordInput, null);
        if (entry !== null) {
          entries.push(entry);
        }
      }
    }
    if (entries.length === 0) {
      return null;
    }
    entries.sort((a, b) => (a.startAddress < b.startAddress ? -1 : a.startAddress > b.startAddress ? 1 : 0));
    return { arch: null, uuid: null, binary: null, loadAddress: null, slide: 0n, entries };
  }

  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const obj = raw as DsymMapInput;
  const binary = typeof obj.binary === 'string' && obj.binary.trim().length > 0 ? obj.binary.trim() : null;
  const arch = typeof obj.arch === 'string' && obj.arch.trim().length > 0 ? obj.arch.trim() : null;
  const uuid = typeof obj.uuid === 'string' && obj.uuid.trim().length > 0 ? obj.uuid.trim() : null;
  const loadAddress = parseDsymAddress(obj.loadAddress);
  const slide = parseDsymAddress(obj.slide) ?? 0n;
  const entries: DsymSymbolEntry[] = [];

  if (Array.isArray(obj.symbols)) {
    for (const item of obj.symbols) {
      const entry = normalizeEntry(item, binary);
      if (entry !== null) {
        entries.push(entry);
      }
    }
  }
  if (Array.isArray(obj.images)) {
    for (const img of obj.images) {
      const imgBinary =
        typeof img.binary === 'string' && img.binary.trim().length > 0
          ? img.binary.trim()
          : binary;
      if (Array.isArray(img.symbols)) {
        for (const item of img.symbols) {
          const entry = normalizeEntry(item, imgBinary);
          if (entry !== null) {
            entries.push(entry);
          }
        }
      }
    }
  }
  if (entries.length === 0) {
    return null;
  }
  entries.sort((a, b) => (a.startAddress < b.startAddress ? -1 : a.startAddress > b.startAddress ? 1 : 0));
  return { arch, uuid, binary, loadAddress, slide, entries };
}

/** Parses a JSON or text dSYM symbol map into a sorted address lookup table. */
export function parseDsymMap(
  input: string | DsymMapInput | readonly DsymSymbolRecordInput[],
): ParsedDsymMap | null {
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.length === 0) {
      return null;
    }
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return parseDsymObject(JSON.parse(trimmed));
      } catch {
        return null;
      }
    }
    return parseDsymTextLines(trimmed);
  }
  return parseDsymObject(input);
}

function findEntryForAddress(
  entries: readonly DsymSymbolEntry[],
  target: bigint,
  binaryFilter?: string,
): DsymSymbolEntry | null {
  let low = 0;
  let high = entries.length - 1;
  let best = -1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (entries[mid]!.startAddress <= target) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  for (let i = best; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (binaryFilter && entry.binary && entry.binary !== binaryFilter) {
      continue;
    }
    if (target === entry.startAddress) {
      return entry;
    }
    if (entry.endAddress !== null && target < entry.endAddress) {
      return entry;
    }
    if (entry.size !== null && entry.size > 0n && target < entry.startAddress + entry.size) {
      return entry;
    }
    if (entry.startAddress < target) {
      break;
    }
  }
  return null;
}

/** Resolves a hexadecimal/numeric runtime address against a parsed dSYM symbol table. */
export function lookupDsymAddress(
  map: ParsedDsymMap,
  address: string | number | bigint,
  options: { readonly slide?: string | number | bigint; readonly binary?: string } = {},
): DsymLookupResult | null {
  const rawAddr = parseDsymAddress(address);
  if (rawAddr === null) {
    return null;
  }
  const explicitSlide = parseDsymAddress(options.slide);
  const candidates: bigint[] = [];
  if (explicitSlide !== null && rawAddr >= explicitSlide) {
    candidates.push(rawAddr - explicitSlide);
  } else if (map.slide > 0n && rawAddr >= map.slide) {
    candidates.push(rawAddr - map.slide);
  }
  candidates.push(rawAddr);

  for (const candidate of candidates) {
    const entry = findEntryForAddress(map.entries, candidate, options.binary);
    if (entry !== null) {
      return {
        address: formatDsymHexAddress(rawAddr),
        symbol: entry.symbol,
        file: entry.file,
        line: entry.line,
        column: entry.column,
        binary: entry.binary,
        offset: Number(candidate - entry.startAddress),
      };
    }
  }
  return null;
}
