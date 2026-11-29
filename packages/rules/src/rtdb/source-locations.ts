/**
 * Source positions for rule nodes in `database.rules.json`.
 *
 * Realtime Database rules files accept `//` and block comments, rule strings
 * that span lines, and a trailing comma before `}` or `]`, as the rules
 * endpoint `firebase deploy` sends them to does. The scanner below reads that
 * text and records the position of every object key,
 * so a rule node addressed by its rule-tree path and kind resolves to the line
 * and column of its key. Comments and string contents never produce keys.
 */

import type { RtdbRuleEvaluation } from './simulation/spec.js';

export type RtdbRuleKind = '.read' | '.write' | '.validate' | '.indexOn';

export interface RtdbSourceLocation {
  /** 1-based line of the rule key. */
  line: number;
  /** 1-based column of the opening quote of the rule key. */
  column: number;
}

interface KeyEntry {
  location: RtdbSourceLocation;
  value: ScannedValue;
}

/** An object maps keys to entries; any other value is a leaf. */
type ScannedValue = Map<string, KeyEntry> | null;

class Scanner {
  private pos = 0;
  private line = 1;
  private lineStart = 0;

  constructor(private readonly text: string) {}

  /** Parses a whole document; returns null when the text is not valid JSONC. */
  parseDocument(): ScannedValue | undefined {
    try {
      this.skipTrivia();
      const value = this.parseValue();
      this.skipTrivia();
      if (this.pos < this.text.length) return undefined;
      return value;
    } catch {
      return undefined;
    }
  }

  private newline(): void {
    this.line++;
    this.lineStart = this.pos;
  }

  private skipTrivia(): void {
    const t = this.text;
    while (this.pos < t.length) {
      const c = t[this.pos];
      if (c === '\n') {
        this.pos++;
        this.newline();
      } else if (c === '\r') {
        this.pos++;
        if (t[this.pos] === '\n') this.pos++;
        this.newline();
      } else if (c === ' ' || c === '\t' || c === '\ufeff') {
        this.pos++;
      } else if (c === '/' && t[this.pos + 1] === '/') {
        while (this.pos < t.length && t[this.pos] !== '\n' && t[this.pos] !== '\r') this.pos++;
      } else if (c === '/' && t[this.pos + 1] === '*') {
        this.pos += 2;
        for (;;) {
          if (this.pos >= t.length) throw new Error('unterminated comment');
          const d = t[this.pos];
          if (d === '*' && t[this.pos + 1] === '/') {
            this.pos += 2;
            break;
          }
          this.pos++;
          if (d === '\n') this.newline();
          else if (d === '\r') {
            if (t[this.pos] === '\n') this.pos++;
            this.newline();
          }
        }
      } else {
        return;
      }
    }
  }

  private parseValue(): ScannedValue {
    const c = this.text[this.pos];
    if (c === '{') return this.parseObject();
    if (c === '[') {
      this.parseArray();
      return null;
    }
    if (c === '"') {
      this.skipString();
      return null;
    }
    this.parseLiteral();
    return null;
  }

  private parseObject(): Map<string, KeyEntry> {
    const entries = new Map<string, KeyEntry>();
    this.pos++;
    this.skipTrivia();
    if (this.text[this.pos] === '}') {
      this.pos++;
      return entries;
    }
    for (;;) {
      this.skipTrivia();
      if (this.text[this.pos] !== '"') throw new Error('expected key');
      const location = { line: this.line, column: this.pos - this.lineStart + 1 };
      const key = this.parseString();
      this.skipTrivia();
      if (this.text[this.pos] !== ':') throw new Error('expected colon');
      this.pos++;
      this.skipTrivia();
      const value = this.parseValue();
      entries.set(key, { location, value });
      this.skipTrivia();
      const next = this.text[this.pos++];
      if (next === '}') return entries;
      if (next !== ',') throw new Error('expected comma');
      this.skipTrivia();
      if (this.text[this.pos] === '}') {
        this.pos++;
        return entries;
      }
    }
  }

  private parseArray(): void {
    this.pos++;
    this.skipTrivia();
    if (this.text[this.pos] === ']') {
      this.pos++;
      return;
    }
    for (;;) {
      this.skipTrivia();
      this.parseValue();
      this.skipTrivia();
      const next = this.text[this.pos++];
      if (next === ']') return;
      if (next !== ',') throw new Error('expected comma');
      this.skipTrivia();
      if (this.text[this.pos] === ']') {
        this.pos++;
        return;
      }
    }
  }

  private skipString(): void {
    const t = this.text;
    const n = t.length;
    this.pos++;
    for (;;) {
      if (this.pos >= n) throw new Error('unterminated string');
      const code = t.charCodeAt(this.pos);
      if (code === 92) {
        if (this.pos + 1 >= n) throw new Error('invalid escape');
        const next = t.charCodeAt(this.pos + 1);
        if (
          next === 34 || next === 92 || next === 47 ||
          next === 98 || next === 102 || next === 110 ||
          next === 114 || next === 116
        ) {
          this.pos += 2;
        } else if (next === 117 && this.pos + 5 < n && isHex4(t, this.pos + 2)) {
          this.pos += 6;
        } else {
          throw new Error('invalid escape');
        }
      } else if (code === 34) {
        this.pos++;
        return;
      } else if (code === 10) {
        this.pos++;
        this.newline();
      } else if (code === 13) {
        this.pos++;
        if (this.pos < n && t.charCodeAt(this.pos) === 10) this.pos++;
        this.newline();
      } else {
        this.pos++;
      }
    }
  }

  private parseString(): string {
    const t = this.text;
    const n = t.length;
    const start = this.pos;
    let needsJsonParse = false;
    this.pos++;
    for (;;) {
      if (this.pos >= n) throw new Error('unterminated string');
      const code = t.charCodeAt(this.pos);
      if (code === 92) {
        needsJsonParse = true;
        if (this.pos + 1 >= n || t.charCodeAt(this.pos + 1) < 0x20) {
          throw new Error('invalid escape');
        }
        this.pos += 2;
      } else if (code === 34) {
        this.pos++;
        break;
      } else if (code === 10) {
        needsJsonParse = true;
        this.pos++;
        this.newline();
      } else if (code === 13) {
        needsJsonParse = true;
        this.pos++;
        if (this.pos < n && t.charCodeAt(this.pos) === 10) this.pos++;
        this.newline();
      } else {
        if (code < 0x20) needsJsonParse = true;
        this.pos++;
      }
    }
    if (!needsJsonParse) return t.slice(start + 1, this.pos - 1);
    // A raw control character inside the string is part of its text.
    // eslint-disable-next-line no-control-regex
    const escaped = t.slice(start, this.pos).replace(/[\u0000-\u001f]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
    return JSON.parse(escaped) as string;
  }

  private parseLiteral(): void {
    const match = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(
      this.text.slice(this.pos, this.pos + 64),
    );
    if (!match) throw new Error('unexpected token');
    this.pos += match[0].length;
  }
}

function locateIn(
  root: Exclude<ScannedValue, null>,
  path: string,
  kind: RtdbRuleKind,
): RtdbSourceLocation | null {
  let node: ScannedValue = root.get('rules')?.value ?? null;
  for (const segment of path.split('/').filter((s) => s.length > 0)) {
    node = node?.get(segment)?.value ?? null;
  }
  return node?.get(kind)?.location ?? null;
}

/**
 * Finds the line and column of a rule key in `database.rules.json` source text.
 *
 * `path` is the rule-tree path of the node, for example `/rooms/$roomId`
 * (leading and trailing slashes optional; `$wildcard` segments are written
 * as they appear in the file). `kind` is the rule key. Returns null when the
 * text is not valid JSON with comments, or the path or key is absent. When a
 * key is duplicated the last occurrence is reported, matching `JSON.parse`.
 */
export function locateRtdbRule(
  source: string,
  path: string,
  kind: RtdbRuleKind,
): RtdbSourceLocation | null {
  const root = new Scanner(source).parseDocument();
  if (!root) return null;
  return locateIn(root, path, kind);
}

/** An evaluation-trace entry with the line of its rule in the rules file. */
export type LocatedRtdbRuleEvaluation = Located<RtdbRuleEvaluation>;

/** A rule node addressed by its rule-tree path and its kind without the dot. */
export interface RtdbRuleAddress {
  path: string;
  kind: 'read' | 'write' | 'validate' | 'indexOn';
}

/** An entry with the line of its rule in the rules file. */
export type Located<T> = T & {
  /** 1-based line of the rule key. Absent when the source does not contain the rule. */
  line?: number;
};

/**
 * Attaches to each entry the line of the rule it addresses: the evaluation
 * trace of a request, or any other list of rule nodes. The source is scanned
 * once for the whole list. An entry whose rule the source does not contain,
 * or every entry when the text is not valid JSON with comments, carries no
 * `line`.
 */
function isHexDigit(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function isHex4(text: string, start: number): boolean {
  return (
    isHexDigit(text.charCodeAt(start)) &&
    isHexDigit(text.charCodeAt(start + 1)) &&
    isHexDigit(text.charCodeAt(start + 2)) &&
    isHexDigit(text.charCodeAt(start + 3))
  );
}

const MAX_LINE_INDEX_ENTRIES = 16;
const MAX_LINE_INDEX_SOURCE_BYTES = 2 * 1024 * 1024;
const lineIndexCache = new Map<string, ReadonlyMap<string, number> | null>();
let lineIndexBytes = 0;

function flattenRuleLines(node: Map<string, KeyEntry>, path: string, out: Map<string, number>): void {
  for (const [key, entry] of node) {
    if (key === '.read' || key === '.write' || key === '.validate' || key === '.indexOn') {
      out.set(`${path}\u0000${key}`, entry.location.line);
    }
    if (entry.value !== null && key.length > 0 && !key.includes('/')) {
      const childPath = path === '/' ? `/${key}` : `${path}/${key}`;
      flattenRuleLines(entry.value, childPath, out);
    }
  }
}

function getLineIndex(source: string): ReadonlyMap<string, number> | null {
  if (source.length <= MAX_LINE_INDEX_SOURCE_BYTES) {
    const cached = lineIndexCache.get(source);
    if (cached !== undefined) {
      lineIndexCache.delete(source);
      lineIndexCache.set(source, cached);
      return cached;
    }
  }
  const root = new Scanner(source).parseDocument();
  let table: Map<string, number> | null = null;
  if (root) {
    const rulesNode = root.get('rules')?.value ?? null;
    table = new Map<string, number>();
    if (rulesNode !== null) flattenRuleLines(rulesNode, '/', table);
  }
  if (source.length <= MAX_LINE_INDEX_SOURCE_BYTES) {
    while (
      lineIndexCache.size > 0 &&
      (lineIndexCache.size >= MAX_LINE_INDEX_ENTRIES || lineIndexBytes + source.length > MAX_LINE_INDEX_SOURCE_BYTES)
    ) {
      const oldest = lineIndexCache.keys().next().value;
      if (oldest === undefined) break;
      lineIndexCache.delete(oldest);
      lineIndexBytes -= oldest.length;
    }
    lineIndexCache.set(source, table);
    lineIndexBytes += source.length;
  }
  return table;
}

function normalizeLookupPath(path: string): string {
  if (path === '/') return '/';
  if (path.length > 1 && path.charCodeAt(0) === 47 && path.charCodeAt(path.length - 1) !== 47 && !path.includes('//')) {
    return path;
  }
  const parts = path.split('/').filter((s) => s.length > 0);
  return parts.length === 0 ? '/' : `/${parts.join('/')}`;
}

export function locateRtdbTrace<T extends RtdbRuleAddress>(
  source: string,
  trace: readonly T[],
): Located<T>[] {
  const index = getLineIndex(source);
  return trace.map((entry) => {
    const line = index?.get(`${normalizeLookupPath(entry.path)}\u0000.${entry.kind}`);
    return line !== undefined ? { ...entry, line } : { ...entry };
  });
}
