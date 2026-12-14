/**
 * Pure formatting, filtering, and enforcement/debug summary helpers for the
 * Pyric Studio App Check surface.
 */
import type { SandboxEvent } from 'pyric/sandbox';
import { defaultFormatTime } from '@pyric/ui/traffic';
import type {
  AppCheckClearConsumedResult,
  AppCheckStatusData,
  AppCheckTokenIssuer,
  AppCheckTokenMetadata,
} from './app-check-client.js';

export const VIRTUALIZE_THRESHOLD = 50;
/** Reveal filter pills and search only when the active list is long enough to need them. */
export const FILTER_BAR_THRESHOLD = 8;

export type AppCheckSubView = 'tokens' | 'consumed' | 'activity';
export type AppCheckTokenFilter = 'all' | 'active' | 'expired' | 'limited';

export interface AppCheckActivityEntry {
  readonly id: string;
  readonly at: number;
  readonly op: string;
  readonly path?: string;
  readonly denied: boolean;
  readonly reason?: string;
  readonly source?: string;
  readonly issuedBy?: string;
  readonly jti?: string;
  readonly limitedUse?: boolean;
  readonly clearedCount?: number;
}

export interface AppCheckEnforcementSummary {
  readonly verifiedCount: number;
  readonly rejectedCount: number;
  readonly replayRejectedCount: number;
  readonly issuers: readonly AppCheckTokenIssuer[];
  readonly mintSources: readonly string[];
}

export function formatShortTime(ms: number): string {
  if (!Number.isFinite(ms)) return '--:--:--';
  return defaultFormatTime(ms);
}

export function formatIsoTimestamp(ms: number): string {
  if (!Number.isFinite(ms)) return String(ms);
  try {
    return new Date(ms).toISOString();
  } catch {
    return String(ms);
  }
}

export function formatEpochSecondsShort(sec: number): string {
  return formatShortTime(sec * 1000);
}

export function formatEpochSecondsIso(sec: number): string {
  return formatIsoTimestamp(sec * 1000);
}

export function formatTtlDuration(iat: number, exp: number): string {
  const seconds = Math.max(0, Math.round(exp - iat));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) {
    const mins = Math.floor(seconds / 60);
    const rem = seconds % 60;
    return rem === 0 ? `${mins}m` : `${mins}m ${rem}s`;
  }
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  return mins === 0 ? `${hours}h` : `${hours}h ${mins}m`;
}

export function pluralCount(count: number, singular: string, plural: string): string {
  return count === 1 ? `${count} ${singular}` : `${count} ${plural}`;
}

/**
 * Compact label for Firebase app IDs (`1:100000:web:demo-a1b2` -> `web - demo-a1b2`)
 * while callers retain the full `appId` in `title` and accessible copy.
 */
export function formatAppShortLabel(appId: string): string {
  const parts = appId.split(':');
  if (parts.length === 4 && parts[2] && parts[3]) {
    return `${parts[2]} - ${parts[3]}`;
  }
  return appId;
}

export function isRedactedTokenId(tokenId: string): boolean {
  return tokenId.startsWith('redacted-jwt:sha256:');
}

export function keyTokenRecords(
  tokens: readonly AppCheckTokenMetadata[],
): Array<{ readonly key: string; readonly token: AppCheckTokenMetadata }> {
  const seen = new Map<string, number>();
  return tokens.map((token) => {
    const base = `${token.jti}:${token.appId}:${token.iat}:${token.issuedBy}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { key: `${base}#${count}`, token };
  });
}

export function matchesTokenFilter(
  token: AppCheckTokenMetadata,
  filter: AppCheckTokenFilter,
): boolean {
  switch (filter) {
    case 'active':
      return !token.expired;
    case 'expired':
      return token.expired;
    case 'limited':
      return token.limitedUse;
    case 'all':
      return true;
  }
}

export function matchesTokenQuery(token: AppCheckTokenMetadata, rawQuery: string): boolean {
  const needle = rawQuery.trim().toLowerCase();
  if (needle.length === 0) return true;
  return (
    token.jti.toLowerCase().includes(needle) ||
    token.appId.toLowerCase().includes(needle) ||
    token.projectId.toLowerCase().includes(needle) ||
    token.issuedBy.toLowerCase().includes(needle) ||
    (token.limitedUse && 'limited-use'.includes(needle)) ||
    (token.expired ? 'expired'.includes(needle) : 'active'.includes(needle))
  );
}

export function matchesConsumedQuery(tokenId: string, rawQuery: string): boolean {
  const needle = rawQuery.trim().toLowerCase();
  if (needle.length === 0) return true;
  return tokenId.toLowerCase().includes(needle);
}

/** Extract newest-first App Check `service_mutation` events from the sandbox event history. */
export function extractAppCheckActivity(events: readonly SandboxEvent[]): AppCheckActivityEntry[] {
  const out: AppCheckActivityEntry[] = [];
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (!event || event.kind !== 'service_mutation' || event.service !== 'app_check') continue;
    const detail = event.detail ?? {};
    const denied = event.op === 'token_rejected' || event.op === 'token_replay_rejected';
    out.push({
      id: event.id,
      at: event.at,
      op: event.op,
      ...(event.path ? { path: event.path } : {}),
      denied,
      ...(typeof detail.reason === 'string' && detail.reason.length > 0
        ? { reason: detail.reason }
        : {}),
      ...(typeof detail.source === 'string' && detail.source.length > 0
        ? { source: detail.source }
        : {}),
      ...(typeof detail.issuedBy === 'string' && detail.issuedBy.length > 0
        ? { issuedBy: detail.issuedBy }
        : {}),
      ...(typeof detail.jti === 'string' && detail.jti.length > 0 ? { jti: detail.jti } : {}),
      ...(typeof detail.limitedUse === 'boolean' ? { limitedUse: detail.limitedUse } : {}),
      ...(typeof detail.clearedCount === 'number' ? { clearedCount: detail.clearedCount } : {}),
    });
  }
  return out;
}

export function formatActivityOpLabel(op: string): string {
  switch (op) {
    case 'token_minted':
      return 'Token minted';
    case 'limited_use_token_minted':
      return 'Limited-use token minted';
    case 'token_verified':
      return 'Token verified';
    case 'token_rejected':
      return 'Token rejected';
    case 'token_consumed':
      return 'Token consumed';
    case 'token_replay_rejected':
      return 'Replay rejected';
    case 'consumed_tokens_cleared':
      return 'Consumed IDs cleared';
    default:
      return op.replaceAll('_', ' ');
  }
}

export function matchesActivityQuery(entry: AppCheckActivityEntry, rawQuery: string): boolean {
  const needle = rawQuery.trim().toLowerCase();
  if (needle.length === 0) return true;
  if (entry.op.toLowerCase().includes(needle)) return true;
  if (formatActivityOpLabel(entry.op).toLowerCase().includes(needle)) return true;
  if (entry.path && entry.path.toLowerCase().includes(needle)) return true;
  if (entry.jti && entry.jti.toLowerCase().includes(needle)) return true;
  if (entry.reason && entry.reason.toLowerCase().includes(needle)) return true;
  if (entry.issuedBy && entry.issuedBy.toLowerCase().includes(needle)) return true;
  if (entry.source && entry.source.toLowerCase().includes(needle)) return true;
  return false;
}

export function summarizeEnforcementState(
  status: AppCheckStatusData | null,
  tokens: readonly AppCheckTokenMetadata[],
  activity: readonly AppCheckActivityEntry[],
): AppCheckEnforcementSummary {
  void status;
  let verifiedCount = 0;
  let rejectedCount = 0;
  let replayRejectedCount = 0;
  const issuers = new Set<AppCheckTokenIssuer>();
  const mintSources = new Set<string>();

  for (const token of tokens) {
    issuers.add(token.issuedBy);
  }
  for (const entry of activity) {
    if (entry.op === 'token_verified') verifiedCount += 1;
    else if (entry.op === 'token_rejected') rejectedCount += 1;
    else if (entry.op === 'token_replay_rejected') replayRejectedCount += 1;
    if (entry.source) mintSources.add(entry.source);
    if (entry.issuedBy === 'client' || entry.issuedBy === 'admin' || entry.issuedBy === 'worker') {
      issuers.add(entry.issuedBy);
    }
  }

  return {
    verifiedCount,
    rejectedCount,
    replayRejectedCount,
    issuers: [...issuers].sort(),
    mintSources: [...mintSources].sort(),
  };
}

export function formatClearConsumedSummary(result: AppCheckClearConsumedResult): string {
  if (result.clearedCount === 0) {
    return 'No matching consumed token IDs were present to clear.';
  }
  if (result.scope === 'single') {
    const label = result.tokenId ? ` ${result.tokenId}` : '';
    return `Cleared consumed token ID${label}.`;
  }
  return `Cleared ${pluralCount(result.clearedCount, 'consumed token ID', 'consumed token IDs')}.`;
}
