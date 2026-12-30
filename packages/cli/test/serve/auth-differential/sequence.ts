/**
 * Operation sequence types and synthetic domain pools for the seeded Auth
 * differential harness (`sandbox` vs `hosted`).
 */

export const PROJECT_ID = 'pyric-auth-diff';

/** Deterministic starting epoch (2026-06-01T00:00:00.000Z) frozen on both planes. */
export const BASE_CLOCK_MS = Date.UTC(2026, 5, 1, 0, 0, 0, 0);

export const EMAIL_POOL = [
  'alice@example.test',
  'bob@example.test',
  'carol@example.test',
  'dave@example.test',
  'erin@example.test',
] as const;

export const INVALID_EMAIL_POOL = [
  '',
  'not-an-email',
  'missing-domain@',
] as const;

export const PASSWORD_POOL = [
  'pass-alpha-123',
  'pass-beta-456',
  'pass-gamma-789',
  'pass-delta-321',
] as const;

export const WEAK_PASSWORD_POOL = [
  '',
  '123',
  'short',
] as const;

export const CUSTOM_UID_POOL = [
  'ct-alice',
  'ct-bob',
  'ct-carol',
] as const;

export const DISPLAY_NAME_POOL: ReadonlyArray<string | null> = [
  'Alice',
  'Bob Smith',
  'Carol',
  '',
  null,
];

export const PHOTO_URL_POOL: ReadonlyArray<string | null> = [
  'https://example.test/avatars/a.png',
  'https://example.test/avatars/b.png',
  null,
];

export const CLAIM_PRESETS: ReadonlyArray<Record<string, unknown>> = [
  {},
  { role: 'member', tier: 1 },
  { role: 'admin', level: 3, verified: true },
  { org: 'org-1', scopes: ['read', 'write'] },
];

export type AuthStep =
  | { op: 'createUser'; email: string; password: string }
  | { op: 'signInEmail'; email: string; password: string }
  | { op: 'signInAnon' }
  | { op: 'signInCustom'; uid: string; claims?: Record<string, unknown>; malformed?: boolean }
  | { op: 'updateProfile'; displayName?: string | null; photoURL?: string | null }
  | { op: 'updateEmail'; email: string }
  | { op: 'updatePassword'; password: string }
  | { op: 'reauthenticate'; email: string; password: string }
  | { op: 'linkEmail'; email: string; password: string }
  | { op: 'unlinkProvider'; providerId: string }
  | { op: 'getTokenResult'; forceRefresh: boolean }
  | { op: 'reload' }
  | { op: 'signOut' }
  | { op: 'deleteUser' }
  | { op: 'adminSetClaims'; target: 'current' | 'known' | 'missing'; targetIndex: number; claims: Record<string, unknown> }
  | { op: 'adminSetDisabled'; target: 'current' | 'known' | 'missing'; targetIndex: number; disabled: boolean }
  | { op: 'adminRevokeTokens'; target: 'current' | 'known' | 'missing'; targetIndex: number }
  | { op: 'advanceClock'; deltaMs: number }
  | { op: 'listenAuth'; id: number; kind: 'authState' | 'idToken' }
  | { op: 'unlistenAuth'; id: number };

export interface Sequence {
  seed: number;
  steps: AuthStep[];
}
