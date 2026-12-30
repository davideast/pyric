/**
 * Deterministic seeded PRNG and operation sequence generator for the Storage
 * differential harness.
 */

import {
  AUTH_USERS,
  CACHE_CONTROLS,
  CONTENT_LANGUAGES,
  CONTENT_TYPES,
  LIST_PREFIXES,
  OBJECT_PATHS,
  STORAGE_RULES_POOL,
  type MetadataPatchSpec,
  type Sequence,
  type StorageStep,
  type StorageStringFormat,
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

const STRING_PAYLOADS = [
  '',
  'hello-pyric',
  'line1\nline2',
  '{"count":42}',
  'a/b/c=1&2',
] as const;

function randomBytes(rng: Prng): number[] {
  const bucket = rng.weighted<number>([
    [1, 0],
    [4, rng.int(1, 24)],
    [2, rng.int(40, 96)],
    [1, rng.int(130, 180)],
  ]);
  return Array.from({ length: bucket }, () => rng.int(0, 255));
}

function randomCustomMetadata(rng: Prng): Record<string, string> | undefined {
  if (!rng.chance(0.55)) return undefined;
  const out: Record<string, string> = {};
  if (rng.chance(0.7)) out.tag = rng.pick(['v1', 'v2', 'draft', 'final']);
  if (rng.chance(0.5)) out.owner = rng.pick(['alice', 'bob', 'carol']);
  return Object.keys(out).length > 0 ? out : undefined;
}

function makeEncodedString(
  rng: Prng,
): { value: string; format: StorageStringFormat } {
  const format = rng.pick<StorageStringFormat>(['raw', 'base64', 'base64url', 'data_url']);
  const plain = rng.pick(STRING_PAYLOADS);
  if (format === 'raw') {
    return { value: plain, format };
  }
  const b64 = Buffer.from(plain, 'utf8').toString('base64');
  if (format === 'base64') {
    if (rng.chance(0.12)) return { value: '%%%invalid-base64%%%', format };
    return { value: b64, format };
  }
  if (format === 'base64url') {
    if (rng.chance(0.12)) return { value: '%%%invalid-b64url%%%', format };
    return { value: b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''), format };
  }
  if (rng.chance(0.12)) {
    return { value: 'not-a-data-url', format };
  }
  const mime = rng.pick(['text/plain', 'application/json']);
  return { value: `data:${mime};base64,${b64}`, format };
}

function randomMetadataPatch(rng: Prng): MetadataPatchSpec {
  const patch: MetadataPatchSpec = {};
  if (rng.chance(0.55)) patch.contentType = rng.pick(CONTENT_TYPES);
  if (rng.chance(0.45)) patch.cacheControl = rng.chance(0.25) ? null : rng.pick(CACHE_CONTROLS);
  if (rng.chance(0.4)) patch.contentLanguage = rng.chance(0.25) ? null : rng.pick(CONTENT_LANGUAGES);
  if (rng.chance(0.35)) patch.contentDisposition = rng.chance(0.3) ? null : 'inline; filename="doc.txt"';
  if (rng.chance(0.65)) {
    const custom: Record<string, string | null> = {};
    if (rng.chance(0.6)) custom.tag = rng.chance(0.3) ? null : rng.pick(['v2', 'v3', 'archived']);
    if (rng.chance(0.5)) custom.stage = rng.pick(['dev', 'prod']);
    if (Object.keys(custom).length > 0) patch.customMetadata = custom;
  }
  if (Object.keys(patch).length === 0) {
    patch.cacheControl = 'no-cache';
  }
  return patch;
}

export function generateSequence(seed: number, options: GenerateOptions = {}): Sequence {
  const rng = createPrng(seed);
  const minSteps = options.minSteps ?? 22;
  const maxSteps = options.maxSteps ?? 34;
  const length = rng.int(minSteps, maxSteps);
  const initialRules = rng.int(0, STORAGE_RULES_POOL.length - 1);

  const steps: StorageStep[] = [];
  for (let i = 0; i < length; i++) {
    const op = rng.weighted<StorageStep['op']>([
      [15, 'uploadBytes'],
      [10, 'uploadString'],
      [11, 'getMetadata'],
      [9, 'updateMetadata'],
      [11, 'getBytes'],
      [9, 'getDownloadURL'],
      [8, 'list'],
      [7, 'listAll'],
      [8, 'deleteObject'],
      [7, 'signIn'],
      [4, 'signOut'],
      [5, 'rules'],
    ]);

    switch (op) {
      case 'uploadBytes': {
        const path = rng.chance(0.05) ? '' : rng.pick(OBJECT_PATHS);
        const step: Extract<StorageStep, { op: 'uploadBytes' }> = {
          op: 'uploadBytes',
          path,
          bytes: randomBytes(rng),
        };
        if (rng.chance(0.7)) step.contentType = rng.pick(CONTENT_TYPES);
        if (rng.chance(0.4)) step.cacheControl = rng.pick(CACHE_CONTROLS);
        const custom = randomCustomMetadata(rng);
        if (custom !== undefined) step.customMetadata = custom;
        steps.push(step);
        break;
      }

      case 'uploadString': {
        const path = rng.chance(0.05) ? '' : rng.pick(OBJECT_PATHS);
        const { value, format } = makeEncodedString(rng);
        const step: Extract<StorageStep, { op: 'uploadString' }> = {
          op: 'uploadString',
          path,
          value,
          format,
        };
        if (rng.chance(0.45)) step.contentType = rng.pick(CONTENT_TYPES);
        const custom = randomCustomMetadata(rng);
        if (custom !== undefined) step.customMetadata = custom;
        steps.push(step);
        break;
      }

      case 'getMetadata': {
        const path = rng.chance(0.05) ? '' : rng.pick(OBJECT_PATHS);
        steps.push({ op: 'getMetadata', path });
        break;
      }

      case 'updateMetadata': {
        const path = rng.chance(0.05) ? '' : rng.pick(OBJECT_PATHS);
        steps.push({ op: 'updateMetadata', path, patch: randomMetadataPatch(rng) });
        break;
      }

      case 'getBytes': {
        const path = rng.chance(0.05) ? '' : rng.pick(OBJECT_PATHS);
        const step: Extract<StorageStep, { op: 'getBytes' }> = { op: 'getBytes', path };
        if (rng.chance(0.3)) {
          step.maxDownloadSizeBytes = rng.pick([0, 4, 16, 64]);
        }
        steps.push(step);
        break;
      }

      case 'getDownloadURL': {
        const path = rng.chance(0.05) ? '' : rng.pick(OBJECT_PATHS);
        steps.push({ op: 'getDownloadURL', path });
        break;
      }

      case 'list': {
        const prefix = rng.pick(LIST_PREFIXES);
        const step: Extract<StorageStep, { op: 'list' }> = {
          op: 'list',
          prefix,
          pages: rng.int(1, 3),
        };
        if (rng.chance(0.85)) {
          step.maxResults = rng.pick([1, 2, 3, 5]);
        }
        steps.push(step);
        break;
      }

      case 'listAll': {
        steps.push({ op: 'listAll', prefix: rng.pick(LIST_PREFIXES) });
        break;
      }

      case 'deleteObject': {
        const path = rng.chance(0.05) ? '' : rng.pick(OBJECT_PATHS);
        steps.push({ op: 'deleteObject', path });
        break;
      }

      case 'signIn': {
        const identity = rng.pick(AUTH_USERS);
        steps.push({
          op: 'signIn',
          uid: identity.uid,
          ...(identity.claims !== undefined ? { claims: identity.claims } : {}),
        });
        break;
      }

      case 'signOut': {
        steps.push({ op: 'signOut' });
        break;
      }

      case 'rules': {
        steps.push({ op: 'rules', rules: rng.int(0, STORAGE_RULES_POOL.length - 1) });
        break;
      }
    }
  }

  return { seed, initialRules, steps };
}
