#!/usr/bin/env bun
/**
 * Generic pull request hygiene gate for non-sensitive invariants:
 *   1. Added diff lines, changed paths, commit metadata, and PR title/body
 *      must not contain workstation/cloud-workspace paths, corp proxy hosts,
 *      internal tooling trailers or discovery tags, or non-placeholder
 *      credential shapes.
 *   2. Added code/script files must be <= 600 lines; modified or renamed files
 *      at or below 600 lines at the merge base must stay <= 600, and legacy
 *      oversize files must not grow past their merge-base line count unless a
 *      commit in the branch carries an `Oversize-Exempt: <reason>` trailer.
 *      The exemption applies only to line counts, never to hygiene patterns.
 *
 * Usage: bun scripts/ci/privacy-generic.ts <base-sha> <head-sha>
 * PR title/body come from `PR_TITLE_FILE` / `PR_BODY_FILE` (for live re-runs)
 * or `pull_request.title` / `pull_request.body` in `GITHUB_EVENT_PATH`.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { parseNameStatus, type DiffEntry } from './deletion-guard.ts';

export const MAX_LINES = 600;

export interface HygieneRule {
  id: string;
  pattern: RegExp;
  kind: 'term' | 'secret';
}

export interface HygieneFinding {
  ruleId: string;
  source: string;
  location: string;
  snippet: string;
}

export interface OversizeFinding {
  status: string;
  path: string;
  baseLines: number | null;
  headLines: number;
  reason: 'added-over-limit' | 'crossed-limit' | 'grew-legacy-oversize';
}

// Patterns are assembled from fragments so this gate's own source and tests do
// not self-match on added-line scans without needing a risky path allowlist.
const j = (...parts: string[]): string => parts.join('');

export const HYGIENE_RULES: readonly HygieneRule[] = [
  { id: 'workstation-path', pattern: new RegExp(j('/', 'usr/', 'local/', 'google/'), 'gi'), kind: 'term' },
  { id: 'cloud-workspace-path', pattern: new RegExp(j('/', 'google/', 'src/', 'cloud/'), 'gi'), kind: 'term' },
  { id: 'corp-proxy-host', pattern: new RegExp(j('\\.c\\.', 'googlers', '\\.com\\b'), 'gi'), kind: 'term' },
  { id: 'discovery-tag', pattern: new RegExp(j('#Discovered', 'WithOrion\\b'), 'gi'), kind: 'term' },
  { id: 'internal-tag', pattern: new RegExp(j('\\bTAG', '=agy\\b'), 'gi'), kind: 'term' },
  { id: 'conversation-trailer', pattern: new RegExp(j('\\bCONV', '=[0-9a-f]{8}-'), 'gi'), kind: 'term' },
  { id: 'github-token', pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, kind: 'secret' },
  { id: 'github-pat', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, kind: 'secret' },
  { id: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{20,}\b/g, kind: 'secret' },
  { id: 'npmrc-auth-token', pattern: /_authToken\s*=\s*(?!\$\{|<)[A-Za-z0-9._~+/=-]{20,}/g, kind: 'secret' },
  { id: 'aws-access-key', pattern: /\bAKIA[A-Z0-9]{16}\b/g, kind: 'secret' },
  { id: 'gcp-api-key', pattern: /(?<![A-Za-z0-9_-])AIza[A-Za-z0-9_-]{35,}/g, kind: 'secret' },
];

const REPEAT_EIGHT = /(.)\1{7,}/;
const PLACEHOLDER_TOKEN = /1234567890|abcdefghij|example|placeholder|redacted|dummy/i;
const GCP_PLACEHOLDER = /demo|dummy|fake|test|example|synthetic|emulator|offline|sandbox|placeholder|sample|invalid|redacted|blocked|robolectric|canonicalimport|secret|1234567890|abcdefghij/i;
const AUTH_PLACEHOLDER = /blocked|secret|dummy|fake|your[-_]token/i;

export function isPlaceholderSecret(ruleId: string, matched: string): boolean {
  if (REPEAT_EIGHT.test(matched)) return true;
  if (ruleId === 'aws-access-key') return matched.includes('EXAMPLE');
  if (ruleId === 'gcp-api-key') return GCP_PLACEHOLDER.test(matched);
  if (ruleId === 'npmrc-auth-token') {
    const value = matched.slice(matched.indexOf('=') + 1).trim();
    return REPEAT_EIGHT.test(value) || PLACEHOLDER_TOKEN.test(value) || AUTH_PLACEHOLDER.test(value);
  }
  return PLACEHOLDER_TOKEN.test(matched);
}

function sanitize(text: string): string {
  return text.replace(/[\t\r]/g, ' ').replace(/[^\x20-\x7e]/g, '?').slice(0, 180);
}

function makeSnippet(line: string, kind: 'term' | 'secret', start: number, end: number): string {
  if (kind === 'secret') {
    const shown = end - start > 8 ? `${line.slice(start, start + 8)}...` : '***';
    return sanitize(`${line.slice(Math.max(0, start - 16), start)}[${shown}]${line.slice(end, end + 16)}`);
  }
  const left = Math.max(0, start - 32);
  const right = Math.min(line.length, end + 32);
  return sanitize(`${left > 0 ? '...' : ''}${line.slice(left, right)}${right < line.length ? '...' : ''}`);
}

export function scanLine(line: string, source: string, location: string): HygieneFinding[] {
  const findings: HygieneFinding[] = [];
  for (const rule of HYGIENE_RULES) {
    rule.pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = rule.pattern.exec(line)) !== null) {
      if (rule.kind === 'secret' && isPlaceholderSecret(rule.id, match[0])) continue;
      findings.push({
        ruleId: rule.id,
        source,
        location,
        snippet: makeSnippet(line, rule.kind, match.index, match.index + match[0].length),
      });
      break;
    }
  }
  return findings;
}

export function scanText(text: string, source: string, label: string): HygieneFinding[] {
  const findings: HygieneFinding[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    findings.push(...scanLine(lines[i]!, source, `${label}:${i + 1}`));
  }
  return findings;
}

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function parsePlusPath(raw: string): string | null {
  let token = raw.split('\t', 1)[0]!.trim();
  if (token === '/dev/null') return null;
  if (token.startsWith('"') && token.endsWith('"')) token = token.slice(1, -1);
  if (token.startsWith('b/')) token = token.slice(2);
  return token || null;
}

/** Scan added lines and destination paths in a unified diff or `git log -p` stream. */
export function scanUnifiedDiff(diff: string, label = 'diff'): HygieneFinding[] {
  const findings: HygieneFinding[] = [];
  const seenPaths = new Set<string>();
  let currentPath: string | null = null;
  let inHunk = false;
  let newLine = 0;

  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      currentPath = null;
      inHunk = false;
      continue;
    }
    if (!inHunk && line.startsWith('+++ ')) {
      currentPath = parsePlusPath(line.slice(4));
      if (currentPath && !seenPaths.has(currentPath)) {
        seenPaths.add(currentPath);
        findings.push(...scanLine(currentPath, 'path', `${label}:${currentPath}`));
      }
      continue;
    }
    if (line.startsWith('@@ ')) {
      const hunk = HUNK_HEADER.exec(line);
      if (hunk) {
        inHunk = true;
        newLine = Number(hunk[1]);
        continue;
      }
    }
    if (!inHunk) continue;
    if (line.startsWith('+')) {
      findings.push(...scanLine(line.slice(1), 'diff', `${label}:${currentPath ?? '<unknown>'}:${newLine}`));
      newLine++;
    } else if (line.startsWith(' ')) {
      newLine++;
    } else if (!line.startsWith('-') && !line.startsWith('\\ No newline at end of file')) {
      inHunk = false;
      currentPath = null;
    }
  }
  return findings;
}

const CODE_EXTENSION = /\.(?:[cm]?[jt]sx?|sh|kt|swift|py|dart|ya?ml|md)$/;
const LINE_LIMIT_EXCLUDED: readonly RegExp[] = [
  /^\.github\/workflows\//,
  /^docs\//,
  /(?:^|\/)docs\/[^?#]*\.md$/,
  /^packages\/site-docs\/src\/content\/.*\.md$/,
  /(?:^|\/)CHANGELOG\.md$/,
  /^CONTEXT\.md$/,
  /^packages\/conformance\/observations\//,
  /(?:^|\/)(?:bun\.lock|package-lock\.json|pnpm-lock\.yaml)$/,
];

export function isLineLimitCheckedPath(path: string): boolean {
  if (!CODE_EXTENSION.test(path)) return false;
  return !LINE_LIMIT_EXCLUDED.some((rule) => rule.test(path));
}

export function isGeneratedSource(content: string): boolean {
  const head = content.split('\n', 5).join('\n');
  return /(?:generated file|auto-generated|@generated|generated by)/i.test(head)
    && /do not edit/i.test(head);
}

export function countLines(content: string): number {
  if (content.length === 0) return 0;
  let newlines = 0;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) newlines++;
  }
  return content.endsWith('\n') ? newlines : newlines + 1;
}

export interface BlobLookup {
  (ref: string, path: string): string | null;
}

export function checkOversize(
  entries: readonly DiffEntry[],
  baseRef: string,
  headRef: string,
  readBlob: BlobLookup,
  maxLines = MAX_LINES,
): OversizeFinding[] {
  const findings: OversizeFinding[] = [];
  for (const entry of entries) {
    if (entry.status.startsWith('D')) continue;
    if (!isLineLimitCheckedPath(entry.path)) continue;
    const headContent = readBlob(headRef, entry.path);
    if (headContent === null) continue;
    const headLines = countLines(headContent);
    if (headLines <= maxLines) continue;
    if (isGeneratedSource(headContent)) continue;

    if (entry.status.startsWith('A') || entry.status.startsWith('C')) {
      findings.push({ status: entry.status, path: entry.path, baseLines: null, headLines, reason: 'added-over-limit' });
      continue;
    }
    const basePath = entry.status.startsWith('R') && entry.previousPath ? entry.previousPath : entry.path;
    const baseContent = readBlob(baseRef, basePath);
    const baseLines = baseContent === null ? 0 : countLines(baseContent);
    if (baseLines <= maxLines) {
      findings.push({ status: entry.status, path: entry.path, baseLines, headLines, reason: 'crossed-limit' });
    } else if (headLines > baseLines) {
      findings.push({ status: entry.status, path: entry.path, baseLines, headLines, reason: 'grew-legacy-oversize' });
    }
  }
  return findings;
}

export const OVERSIZE_EXEMPT_TRAILER = /^Oversize-Exempt:[ \t]*(?!<reason>(?:[ \t]*$))\S.*$/;

export function findOversizeExemption(parsedTrailerBlocks: readonly string[]): string | null {
  for (const block of parsedTrailerBlocks) {
    for (const line of block.split(/\r?\n/)) {
      if (OVERSIZE_EXEMPT_TRAILER.test(line)) return line.trim();
    }
  }
  return null;
}

export interface VerdictInput {
  hygiene: readonly HygieneFinding[];
  oversize: readonly OversizeFinding[];
  oversizeExemption: string | null;
}

export function verdict(input: VerdictInput): { ok: boolean; report: string } {
  const hygieneOk = input.hygiene.length === 0;
  const oversizeExempted = input.oversize.length > 0 && input.oversizeExemption !== null;
  const oversizeOk = input.oversize.length === 0 || oversizeExempted;
  const ok = hygieneOk && oversizeOk;

  const lines: string[] = [`## Generic privacy & line-limit gate: ${ok ? 'PASS' : 'FAIL'}`, ''];
  if (hygieneOk) {
    lines.push('Hygiene patterns: clean across PR title/body, commits, paths, and added lines.');
  } else {
    lines.push(`Hygiene failures (${input.hygiene.length}):`);
    for (const finding of input.hygiene.slice(0, 100)) {
      lines.push(`- \`${finding.ruleId}\` @ ${finding.location} (${finding.source}): ${finding.snippet}`);
    }
    if (input.hygiene.length > 100) lines.push(`- ... ${input.hygiene.length - 100} more`);
  }
  lines.push('');
  if (input.oversize.length === 0) {
    lines.push(`Line limit (${MAX_LINES}): no added, newly-crossed, or grown oversize code files.`);
  } else {
    lines.push(oversizeExempted
      ? `Line limit (${MAX_LINES}): EXEMPT via \`${input.oversizeExemption}\``
      : `Line limit failures (${input.oversize.length}, cap ${MAX_LINES}):`);
    for (const finding of input.oversize) {
      const base = finding.baseLines === null ? 'new' : String(finding.baseLines);
      const delta = finding.baseLines === null ? '' : ` (+${finding.headLines - finding.baseLines})`;
      lines.push(`- ${finding.status} ${finding.path}: ${base} -> ${finding.headLines}${delta} [${finding.reason}]`);
    }
    if (!oversizeExempted) {
      lines.push('', 'Remedy: split the file or extract helpers so new/normal files are <= 600 lines and legacy oversize files do not grow, or add an `Oversize-Exempt: <reason>` git trailer to a commit in this branch.');
    }
  }
  lines.push('');
  return { ok, report: lines.join('\n') };
}

function git(args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
}

function readBlobFromGit(ref: string, path: string): string | null {
  try {
    const buf = execFileSync('git', ['show', `${ref}:${path}`], {
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    });
    if (buf.subarray(0, 8192).includes(0)) return null;
    return buf.toString('utf8');
  } catch {
    return null;
  }
}

function readPullRequestMeta(): { title: string; body: string; headRef: string } {
  let title: string | null = process.env.PR_TITLE_FILE ? readFileSync(process.env.PR_TITLE_FILE, 'utf8') : null;
  let body: string | null = process.env.PR_BODY_FILE ? readFileSync(process.env.PR_BODY_FILE, 'utf8') : null;
  let headRef = process.env.PR_HEAD_REF ?? '';
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (eventPath && (title === null || body === null || !headRef)) {
    const event = JSON.parse(readFileSync(eventPath, 'utf8')) as {
      pull_request?: { title?: string | null; body?: string | null; head?: { ref?: string | null } | null };
    };
    if (title === null) title = event.pull_request?.title ?? '';
    if (body === null) body = event.pull_request?.body ?? '';
    if (!headRef) headRef = event.pull_request?.head?.ref ?? '';
  } else if (process.env.GITHUB_ACTIONS && (title === null || body === null)) {
    throw new Error('PR_TITLE_FILE/PR_BODY_FILE or GITHUB_EVENT_PATH is required in CI');
  }
  return { title: title ?? '', body: body ?? '', headRef };
}

function scanCommitsAndTrailers(range: string): { findings: HygieneFinding[]; trailerBlocks: string[] } {
  const findings: HygieneFinding[] = [];
  const trailerBlocks: string[] = [];
  const raw = git(['log', '--format=%x1e%H%x1f%an <%ae>%x1f%cn <%ce>%x1f%B', range]);
  for (const record of raw.split('\x1e')) {
    if (!record.trim()) continue;
    const parts = record.split('\x1f');
    if (parts.length < 4) continue;
    const sha = parts[0]!.trim().slice(0, 12);
    const author = parts[1]!;
    const committer = parts[2]!;
    const message = parts.slice(3).join('\x1f');
    findings.push(...scanLine(author, 'commit-author', `commit:${sha}:author`));
    if (committer !== author) findings.push(...scanLine(committer, 'commit-author', `commit:${sha}:committer`));
    findings.push(...scanText(message, 'commit-msg', `commit:${sha}:msg`));
    const parsed = execFileSync('git', ['interpret-trailers', '--parse'], {
      input: message,
      encoding: 'utf8',
    });
    if (parsed.trim()) trailerBlocks.push(parsed);
  }
  return { findings, trailerBlocks };
}

function main(): void {
  const [baseSha, headSha] = process.argv.slice(2);
  if (!baseSha || !headSha) throw new Error('usage: privacy-generic.ts <base-sha> <head-sha>');
  const mergeBase = git(['merge-base', baseSha, headSha]).trim();
  const range = `${mergeBase}..${headSha}`;

  const meta = readPullRequestMeta();
  const hygiene: HygieneFinding[] = [
    ...(meta.headRef ? scanLine(meta.headRef, 'branch', 'pr:headRef') : []),
    ...scanText(meta.title, 'pr-title', 'pr:title'),
    ...scanText(meta.body, 'pr-body', 'pr:body'),
  ];
  const commitScan = scanCommitsAndTrailers(range);
  hygiene.push(...commitScan.findings);
  const patch = git(['log', '-p', '-U0', '--no-merges', '--format=commit %H', range]);
  hygiene.push(...scanUnifiedDiff(patch, 'diff'));

  const entries = parseNameStatus(git(['diff', '--name-status', '-z', '--find-renames', mergeBase, headSha]));
  const oversize = checkOversize(entries, mergeBase, headSha, readBlobFromGit);
  const oversizeExemption = oversize.length > 0 ? findOversizeExemption(commitScan.trailerBlocks) : null;

  const { ok, report } = verdict({ hygiene, oversize, oversizeExemption });
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  if (!ok) process.exit(1);
}

if (import.meta.main) main();
