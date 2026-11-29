/** Realtime Database rules file text: the reader every RTDB rules load path uses. */

/**
 * Strip JavaScript-style line comments (`//...`) and block comments (`/*...*\/`)
 * from JSON source text without altering string literals. Realtime Database
 * rules files permit comment blocks, requiring pre-processing before evaluation.
 */
export function stripJsonComments(text: string): string {
  const n = text.length;
  const chunks: string[] = [];
  let modified = false;
  let chunkStart = 0;
  let inString = false;
  let i = 0;

  const flush = (end: number): void => {
    modified = true;
    if (end > chunkStart) chunks.push(text.slice(chunkStart, end));
  };

  while (i < n) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 92) {
        i += i + 1 < n ? 2 : 1;
        continue;
      }
      if (c === 34) inString = false;
      i++;
      continue;
    }

    if (c === 34) {
      inString = true;
      i++;
      continue;
    }

    if (c === 47 && i + 1 < n) {
      const next = text.charCodeAt(i + 1);
      if (next === 47) {
        flush(i);
        i += 2;
        while (i < n) {
          const ch = text.charCodeAt(i);
          if (ch === 10 || ch === 13) break;
          i++;
        }
        chunkStart = i;
        continue;
      }
      if (next === 42) {
        flush(i);
        i += 2;
        let newlines = '';
        while (i < n) {
          const ch = text.charCodeAt(i);
          if (ch === 42 && i + 1 < n && text.charCodeAt(i + 1) === 47) {
            i += 2;
            break;
          }
          // Preserve line numbering for accurate diagnostics.
          if (ch === 10) newlines += '\n';
          else if (ch === 13) newlines += '\r';
          i++;
        }
        if (newlines.length > 0) chunks.push(newlines);
        chunkStart = i;
        continue;
      }
    }
    i++;
  }

  if (!modified) return text;
  if (chunkStart < n) chunks.push(text.slice(chunkStart, n));
  return chunks.join('');
}

const STRING_CONTROL_ESCAPES: Readonly<Record<number, string>> = {
  10: '\\n',
  13: '\\r',
  9: '\\t',
};

function escapeStringControl(code: number): string {
  const named = STRING_CONTROL_ESCAPES[code];
  if (named !== undefined) return named;
  return `\\u${code.toString(16).padStart(4, '0')}`;
}

function isJsonWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

/** True when the next non-whitespace character after `index` closes an object or array. */
function closesContainerAfter(text: string, index: number): boolean {
  let next = index + 1;
  const n = text.length;
  while (next < n && isJsonWhitespaceCode(text.charCodeAt(next))) next++;
  if (next >= n) return false;
  const closer = text.charCodeAt(next);
  return closer === 125 || closer === 93;
}

/**
 * Turn Realtime Database rules text into strict JSON text for `JSON.parse`.
 * A rules file Firebase deploys may carry three things strict JSON refuses:
 * line and block comments, a rule expression broken across lines inside its
 * string, and a trailing comma before `}` or `]`. Comments are removed, raw
 * control characters inside a string are escaped (a line break stays a line
 * break in the parsed expression, where it is whitespace), and trailing commas
 * are dropped. String contents are otherwise unchanged, and every other
 * malformation is left for `JSON.parse` to report.
 */
export function toStrictRulesJson(text: string): string {
  const source = stripJsonComments(text);
  const n = source.length;
  const chunks: string[] = [];
  let modified = false;
  let chunkStart = 0;
  let inString = false;
  let lastSignificant = 0;
  let i = 0;

  const flush = (end: number): void => {
    modified = true;
    if (end > chunkStart) chunks.push(source.slice(chunkStart, end));
  };

  while (i < n) {
    const code = source.charCodeAt(i);
    if (inString) {
      if (code === 92) {
        i += 2;
        continue;
      }
      if (code === 34) {
        inString = false;
        i++;
        continue;
      }
      if (code < 0x20) {
        flush(i);
        chunks.push(escapeStringControl(code));
        i++;
        chunkStart = i;
        continue;
      }
      i++;
      continue;
    }

    if (code === 34) {
      inString = true;
      lastSignificant = 34;
      i++;
      continue;
    }

    if (code === 44) {
      const followsMember =
        lastSignificant !== 0 &&
        lastSignificant !== 123 &&
        lastSignificant !== 91 &&
        lastSignificant !== 44;
      if (followsMember && closesContainerAfter(source, i)) {
        flush(i);
        i++;
        chunkStart = i;
        continue;
      }
    }

    if (!isJsonWhitespaceCode(code)) lastSignificant = code;
    i++;
  }

  if (!modified) return source;
  if (chunkStart < n) chunks.push(source.slice(chunkStart, n));
  return chunks.join('');
}
