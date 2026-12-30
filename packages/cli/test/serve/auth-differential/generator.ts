/**
 * Deterministic seeded PRNG and stateful operation sequence generator for the
 * Auth differential harness.
 */

import {
  CLAIM_PRESETS,
  CUSTOM_UID_POOL,
  DISPLAY_NAME_POOL,
  EMAIL_POOL,
  INVALID_EMAIL_POOL,
  PASSWORD_POOL,
  PHOTO_URL_POOL,
  WEAK_PASSWORD_POOL,
  type AuthStep,
  type Sequence,
} from './sequence.js';

export interface Prng {
  next(): number;
  int(min: number, max: number): number;
  chance(probability: number): boolean;
  pick<T>(items: readonly T[]): T;
  weighted<T>(entries: ReadonlyArray<readonly [number, T]>): T;
}

export function createPrng(seed: number): Prng {
  let state = seed >>> 0;

  function next(): number {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  }

  function int(min: number, max: number): number {
    return min + Math.floor(next() * (max - min + 1));
  }

  function chance(probability: number): boolean {
    return next() < probability;
  }

  function pick<T>(items: readonly T[]): T {
    if (items.length === 0) {
      throw new Error('Cannot pick from an empty array.');
    }
    return items[Math.floor(next() * items.length)] as T;
  }

  function weighted<T>(entries: ReadonlyArray<readonly [number, T]>): T {
    let total = 0;
    for (const [weight] of entries) {
      total += weight;
    }
    let roll = next() * total;
    for (const [weight, item] of entries) {
      roll -= weight;
      if (roll <= 0) {
        return item;
      }
    }
    return entries[entries.length - 1]![1];
  }

  return { next, int, chance, pick, weighted };
}

export interface GenerateOptions {
  minSteps?: number;
  maxSteps?: number;
}

interface TrackedAccount {
  email: string;
  password: string;
}

export function generateSequence(seed: number, options: GenerateOptions = {}): Sequence {
  const rng = createPrng(seed);
  const minSteps = options.minSteps ?? 22;
  const maxSteps = options.maxSteps ?? 34;
  const length = rng.int(minSteps, maxSteps);

  const steps: AuthStep[] = [];
  const knownEmails = new Map<string, TrackedAccount>();
  const activeListeners: number[] = [];
  let nextListenerId = 0;
  let signedInEmail: string | null = null;

  for (let i = 0; i < length; i++) {
    const hasAccounts = knownEmails.size > 0;
    const op = rng.weighted<AuthStep['op']>([
      [11, 'createUser'],
      [11, 'signInEmail'],
      [6, 'signInAnon'],
      [8, 'signInCustom'],
      [9, 'updateProfile'],
      [7, 'updateEmail'],
      [7, 'updatePassword'],
      [6, 'reauthenticate'],
      [5, 'linkEmail'],
      [4, 'unlinkProvider'],
      [11, 'getTokenResult'],
      [6, 'reload'],
      [7, 'signOut'],
      [5, 'deleteUser'],
      [8, 'adminSetClaims'],
      [5, 'adminSetDisabled'],
      [6, 'adminRevokeTokens'],
      [5, 'advanceClock'],
      [activeListeners.length < 2 ? 4 : 0, 'listenAuth'],
      [activeListeners.length > 0 ? 3 : 0, 'unlistenAuth'],
    ]);

    switch (op) {
      case 'createUser': {
        const useBadEmail = rng.chance(0.12);
        const useWeakPass = !useBadEmail && rng.chance(0.12);
        const email = useBadEmail ? rng.pick(INVALID_EMAIL_POOL) : rng.pick(EMAIL_POOL);
        const password = useWeakPass ? rng.pick(WEAK_PASSWORD_POOL) : rng.pick(PASSWORD_POOL);
        steps.push({ op: 'createUser', email, password });
        if (!useBadEmail && !useWeakPass && !knownEmails.has(email)) {
          knownEmails.set(email, { email, password });
          signedInEmail = email;
        }
        break;
      }

      case 'signInEmail': {
        if (hasAccounts && rng.chance(0.75)) {
          const acct = rng.pick([...knownEmails.values()]);
          const wrongPass = rng.chance(0.2);
          const password = wrongPass ? 'wrong-password-999' : acct.password;
          steps.push({ op: 'signInEmail', email: acct.email, password });
          if (!wrongPass) {
            signedInEmail = acct.email;
          }
        } else {
          const email = rng.chance(0.15) ? rng.pick(INVALID_EMAIL_POOL) : rng.pick(EMAIL_POOL);
          const password = rng.pick(PASSWORD_POOL);
          steps.push({ op: 'signInEmail', email, password });
        }
        break;
      }

      case 'signInAnon': {
        steps.push({ op: 'signInAnon' });
        signedInEmail = null;
        break;
      }

      case 'signInCustom': {
        const malformed = rng.chance(0.12);
        const uid = rng.pick(CUSTOM_UID_POOL);
        const claims = rng.chance(0.6) ? rng.pick(CLAIM_PRESETS) : undefined;
        steps.push({
          op: 'signInCustom',
          uid,
          ...(claims !== undefined ? { claims } : {}),
          ...(malformed ? { malformed: true } : {}),
        });
        if (!malformed) {
          signedInEmail = null;
        }
        break;
      }

      case 'updateProfile': {
        const step: Extract<AuthStep, { op: 'updateProfile' }> = { op: 'updateProfile' };
        if (rng.chance(0.75)) {
          step.displayName = rng.pick(DISPLAY_NAME_POOL);
        }
        if (rng.chance(0.75)) {
          step.photoURL = rng.pick(PHOTO_URL_POOL);
        }
        steps.push(step);
        break;
      }

      case 'updateEmail': {
        const useBad = rng.chance(0.15);
        const email = useBad ? rng.pick(INVALID_EMAIL_POOL) : rng.pick(EMAIL_POOL);
        steps.push({ op: 'updateEmail', email });
        if (!useBad && signedInEmail !== null && !knownEmails.has(email)) {
          const prev = knownEmails.get(signedInEmail);
          if (prev !== undefined) {
            knownEmails.delete(signedInEmail);
            knownEmails.set(email, { email, password: prev.password });
            signedInEmail = email;
          }
        }
        break;
      }

      case 'updatePassword': {
        const useWeak = rng.chance(0.15);
        const password = useWeak ? rng.pick(WEAK_PASSWORD_POOL) : rng.pick(PASSWORD_POOL);
        steps.push({ op: 'updatePassword', password });
        if (!useWeak && signedInEmail !== null) {
          const prev = knownEmails.get(signedInEmail);
          if (prev !== undefined) {
            knownEmails.set(signedInEmail, { email: prev.email, password });
          }
        }
        break;
      }

      case 'reauthenticate': {
        const acct = signedInEmail !== null ? knownEmails.get(signedInEmail) : undefined;
        if (acct !== undefined && rng.chance(0.75)) {
          const wrongPass = rng.chance(0.2);
          steps.push({
            op: 'reauthenticate',
            email: acct.email,
            password: wrongPass ? 'wrong-reauth-pass' : acct.password,
          });
        } else {
          steps.push({
            op: 'reauthenticate',
            email: rng.pick(EMAIL_POOL),
            password: rng.pick(PASSWORD_POOL),
          });
        }
        break;
      }

      case 'linkEmail': {
        const email = rng.pick(EMAIL_POOL);
        const password = rng.chance(0.1) ? rng.pick(WEAK_PASSWORD_POOL) : rng.pick(PASSWORD_POOL);
        steps.push({ op: 'linkEmail', email, password });
        if (password.length >= 6 && !knownEmails.has(email)) {
          knownEmails.set(email, { email, password });
        }
        break;
      }

      case 'unlinkProvider': {
        const providerId = rng.pick(['password', 'google.com', 'phone']);
        steps.push({ op: 'unlinkProvider', providerId });
        break;
      }

      case 'getTokenResult': {
        steps.push({ op: 'getTokenResult', forceRefresh: rng.chance(0.55) });
        break;
      }

      case 'reload': {
        steps.push({ op: 'reload' });
        break;
      }

      case 'signOut': {
        steps.push({ op: 'signOut' });
        signedInEmail = null;
        break;
      }

      case 'deleteUser': {
        steps.push({ op: 'deleteUser' });
        if (signedInEmail !== null) {
          knownEmails.delete(signedInEmail);
          signedInEmail = null;
        }
        break;
      }

      case 'adminSetClaims': {
        const target = rng.weighted<'current' | 'known' | 'missing'>([
          [6, 'current'],
          [3, 'known'],
          [1, 'missing'],
        ]);
        steps.push({
          op: 'adminSetClaims',
          target,
          targetIndex: rng.int(0, 4),
          claims: rng.pick(CLAIM_PRESETS),
        });
        break;
      }

      case 'adminSetDisabled': {
        const target = rng.weighted<'current' | 'known' | 'missing'>([
          [5, 'current'],
          [4, 'known'],
          [1, 'missing'],
        ]);
        steps.push({
          op: 'adminSetDisabled',
          target,
          targetIndex: rng.int(0, 4),
          disabled: rng.chance(0.55),
        });
        break;
      }

      case 'adminRevokeTokens': {
        const target = rng.weighted<'current' | 'known' | 'missing'>([
          [7, 'current'],
          [2, 'known'],
          [1, 'missing'],
        ]);
        steps.push({
          op: 'adminRevokeTokens',
          target,
          targetIndex: rng.int(0, 4),
        });
        break;
      }

      case 'advanceClock': {
        const deltaMs = rng.pick([2_000, 10_000, 360_000]);
        steps.push({ op: 'advanceClock', deltaMs });
        break;
      }

      case 'listenAuth': {
        const id = nextListenerId++;
        const kind = rng.chance(0.5) ? 'authState' : 'idToken';
        activeListeners.push(id);
        steps.push({ op: 'listenAuth', id, kind });
        break;
      }

      case 'unlistenAuth': {
        const idx = rng.int(0, activeListeners.length - 1);
        const id = activeListeners.splice(idx, 1)[0]!;
        steps.push({ op: 'unlistenAuth', id });
        break;
      }
    }
  }

  return { seed, steps };
}
