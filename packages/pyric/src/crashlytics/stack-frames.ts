/**
 * Isomorphic stack-frame parser for V8/Node/Bun JS, Safari/Firefox JSC,
 * Android/Kotlin JVM, and Apple/Swift dSYM stack traces.
 */

export type ParsedRawStackFrame =
  | {
      readonly kind: 'js';
      readonly indent: string;
      readonly symbol: string | null;
      readonly file: string;
      readonly line: number;
      readonly column: number;
    }
  | {
      readonly kind: 'jvm';
      readonly indent: string;
      readonly obfuscatedClass: string;
      readonly obfuscatedMethod: string;
      readonly locationPart: string;
    }
  | {
      readonly kind: 'dsym';
      readonly indent: string;
      readonly address: string;
      readonly binary?: string;
    };

const V8_FRAME_WITH_FN_RE = /^(\s*)at\s+(?:async\s+)?(.+?)\s+\((.+):(\d+):(\d+)\)\s*$/;
const V8_FRAME_BARE_RE = /^(\s*)at\s+(?:async\s+)?(.+):(\d+):(\d+)\s*$/;
const V8_FRAME_LINE_ONLY_RE =
  /^(\s*)at\s+(?:async\s+)?(?:(.+?)\s+\((.+):(\d+)\)|(.+):(\d+))\s*$/;
const JSC_FRAME_RE = /^(\s*)([^@\s]*)@(.+?):(\d+)(?::(\d+))?\s*$/;
const JVM_FRAME_RE = /^(\s*)at\s+([a-zA-Z0-9_.$]+)\.([a-zA-Z0-9_<>$]+)\(([^()]*)\)\s*$/;
const SWIFT_FRAME_RE =
  /^(\s*)\{\[(0x[0-9a-fA-F]+)(?:\s*\+\s*\d+)?\]\s*(?:([^-\s][^-]*?)\s*-\s*)?(.+?)(?::(\d+))?\}\s*$/;
const APPLE_FRAME_RE = /^(\s*)\d+\s+(\S+)\s+(0x[0-9a-fA-F]+)\s+(.*)$/;
const BARE_HEX_FRAME_RE = /^(\s*)(?:at\s+)?(0x[0-9a-fA-F]{4,})(?:\s+\+\s+\d+)?\s*$/;

/** Parses one stack trace line into a structured frame, or `null` for non-frame lines. */
export function parseRawStackFrame(line: string): ParsedRawStackFrame | null {
  const v8Fn = V8_FRAME_WITH_FN_RE.exec(line);
  if (v8Fn !== null) {
    return {
      kind: 'js',
      indent: v8Fn[1]!,
      symbol: v8Fn[2]!.trim(),
      file: v8Fn[3]!.trim(),
      line: Number.parseInt(v8Fn[4]!, 10),
      column: Number.parseInt(v8Fn[5]!, 10),
    };
  }

  const v8Bare = V8_FRAME_BARE_RE.exec(line);
  if (v8Bare !== null) {
    return {
      kind: 'js',
      indent: v8Bare[1]!,
      symbol: null,
      file: v8Bare[2]!.trim(),
      line: Number.parseInt(v8Bare[3]!, 10),
      column: Number.parseInt(v8Bare[4]!, 10),
    };
  }

  const v8LineOnly = V8_FRAME_LINE_ONLY_RE.exec(line);
  if (v8LineOnly !== null) {
    const genFile = (v8LineOnly[3] ?? v8LineOnly[5] ?? '').trim();
    const genLine = Number.parseInt(v8LineOnly[4] ?? v8LineOnly[6] ?? '0', 10);
    if (genFile.length > 0 && genLine > 0) {
      return {
        kind: 'js',
        indent: v8LineOnly[1]!,
        symbol: v8LineOnly[2] ? v8LineOnly[2].trim() : null,
        file: genFile,
        line: genLine,
        column: 1,
      };
    }
  }

  const jsc = JSC_FRAME_RE.exec(line);
  if (jsc !== null && !line.trimStart().startsWith('//#')) {
    return {
      kind: 'js',
      indent: jsc[1]!,
      symbol: jsc[2] && jsc[2].trim().length > 0 ? jsc[2].trim() : null,
      file: jsc[3]!.trim(),
      line: Number.parseInt(jsc[4]!, 10),
      column: jsc[5] ? Number.parseInt(jsc[5], 10) : 1,
    };
  }

  const jvm = JVM_FRAME_RE.exec(line);
  if (jvm !== null) {
    return {
      kind: 'jvm',
      indent: jvm[1]!,
      obfuscatedClass: jvm[2]!,
      obfuscatedMethod: jvm[3]!,
      locationPart: jvm[4]!,
    };
  }

  const swift = SWIFT_FRAME_RE.exec(line);
  if (swift !== null) {
    return {
      kind: 'dsym',
      indent: swift[1]!,
      address: swift[2]!,
      binary: swift[3],
    };
  }

  const apple = APPLE_FRAME_RE.exec(line);
  if (apple !== null) {
    return {
      kind: 'dsym',
      indent: apple[1]!,
      address: apple[3]!,
      binary: apple[2],
    };
  }

  const bareHex = BARE_HEX_FRAME_RE.exec(line);
  if (bareHex !== null) {
    return {
      kind: 'dsym',
      indent: bareHex[1]!,
      address: bareHex[2]!,
    };
  }

  return null;
}
