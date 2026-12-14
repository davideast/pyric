/**
 * Persisted branches: the on-disk form of the in-memory branch primitive.
 *
 * THE FORMAT, stated once because the CLI and Studio both read it.
 *
 *   <project>/.pyric/state/branches/<name>/
 *     manifest.json          { format, created, base, eventCount }
 *     events.json            the applied event log, a JSON array of SandboxEvent
 *     candidate-rules.json   the rule sources the fork installed in place of
 *                            the base's, absent when the fork installed none
 *     base/firestore.json    the forked base state, one file per service:
 *     base/database.json       documents, the Realtime Database envelope,
 *     base/storage.json        objects with base64 bytes and metadata,
 *     base/auth.json           accounts and provider config, the three
 *     base/rules.json          rule sources, and optional Messaging broker
 *     base/messaging.json      state (tokens, tombstones, topic subscriptions)
 *     state/<service>.json   what the branch holds now, the same six files
 *
 * One file per service rather than one bundle, so a reader opening the
 * directory sees which services a branch carries without decoding anything,
 * and two changes to different services never rewrite the same file. The
 * directory name is the branch name and is the join key, so the manifest does
 * not repeat it: the directory is the index, exactly as the authored record
 * convention states. `base` is `live` or the name of the checkpoint the fork
 * was taken from.
 *
 * Why the branch carries two states rather than a base and a replayable log.
 * The event log records Firestore writes, which is one of the six services a
 * branch holds. A branch that had uploaded a Storage object or created an
 * account could not be rebuilt from its base and its log, so the log is what
 * was applied and `state/` is what the branch holds. `base/` stays because a
 * promotion is a delta against it: state on the target the branch never
 * touched has to survive landing, and only the base says which state that is.
 *
 * This module reads and writes files, so it is Node only and is published at
 * the `pyric/sandbox/branches/store` subpath rather than from the browser
 * barrel `pyric/sandbox`.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DOC_VALUE_ENCODING } from '../../firestore/internal/value-codec.js';

import {
  SANDBOX_SERVICES,
  captureFullState,
  inlineStorageBytes,
  type FullSandboxState,
  type SandboxService,
} from '../full-state.js';
import { assertInlineStorageFits, type InlineStorageDocument } from '../internal/inline-storage-limit.js';
import { wallClockState, type SandboxClockState } from '../clock.js';
import type { SandboxEvent } from '../types/index.js';
import { fork, type Branch, type BranchCandidateRules } from './engine.js';

/** The tag every branch manifest carries, so an unrelated directory is not read as one. */
export const BRANCH_FORMAT = 'pyric-branch-v2';

/** Where branches live, relative to the project directory. */
export const BRANCH_STORE_RELATIVE = join('.pyric', 'state', 'branches');

const MANIFEST_FILE = 'manifest.json';
const EVENTS_FILE = 'events.json';
const CANDIDATE_RULES_FILE = 'candidate-rules.json';
const CLOCK_FILE = 'clock.json';
const FIRESTORE_ENCODING_FILE = 'firestore-encoding.json';
const BASE_DIRECTORY = 'base';
const STATE_DIRECTORY = 'state';

/** A branch's Storage file, and what to use past the inline limit. */
const BRANCH_STORAGE_FILE: InlineStorageDocument = {
  document: "A branch's `storage.json`",
  instead: 'In-process branches and new uploads on a branch carry their Storage bytes inline, so delete or shrink ' +
    'inline objects until the total fits before saving the branch. On the Node host (`pyric sandbox --hosted`), ' +
    'forked branches and `pyric snapshot` refer to existing Storage object bytes by SHA-256 hash.',
};

/** The names a branch may take: one path segment, so a name can never escape the store. */
export const BRANCH_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** A branch name the store refuses. Thrown rather than returned: it is a caller mistake. */
export class BranchNameError extends Error {
  constructor(name: string) {
    super(
      `'${name}' is not a branch name. A branch name is 1 to 64 characters of lowercase letters, digits, dot, dash, or underscore, starting with a letter or digit.`,
    );
    this.name = 'BranchNameError';
  }
}

/** The manifest a branch directory carries, without the name its directory already states. */
export interface BranchManifest {
  format: typeof BRANCH_FORMAT;
  /** When the branch was forked, as an ISO 8601 instant. */
  created: string;
  /** `live`, or the name of the checkpoint the fork was taken from. */
  base: string;
  /** How many events have been applied to the branch. */
  eventCount: number;
}

/** One entry of a branch listing: the manifest plus the name the directory carries. */
export interface BranchListing extends BranchManifest {
  name: string;
}

/** A loaded branch: the rebuilt in-memory branch plus what the manifest recorded. */
export interface LoadedBranch {
  name: string;
  branch: Branch;
  manifest: BranchManifest;
}

/** What a save records beyond the branch itself. */
export interface SaveBranchOptions {
  /** `live`, or the name of the checkpoint the fork was taken from. */
  base: string;
  /** The creation instant to record. Defaults to now, which is what a fork wants. */
  created?: string;
}

/** Reject a name that is not one path segment of the branch store. */
function assertBranchName(name: string): void {
  if (!BRANCH_NAME_PATTERN.test(name)) throw new BranchNameError(name);
}

/** The directory one branch occupies. */
export function branchDirectory(projectDir: string, name: string): string {
  assertBranchName(name);
  return join(projectDir, BRANCH_STORE_RELATIVE, name);
}

/** The file one service's slice of a stored state occupies. */
function stateServicePath(dir: string, stateDir: string, service: SandboxService): string {
  return join(dir, stateDir, `${service}.json`);
}

/** Write one full state as one file per service. */
function writeState(dir: string, stateDir: string, state: FullSandboxState): void {
  mkdirSync(join(dir, stateDir), { recursive: true });
  for (const service of SANDBOX_SERVICES) {
    const filePath = stateServicePath(dir, stateDir, service);
    const slice = state[service];
    if (slice === undefined) {
      rmSync(filePath, { force: true });
      continue;
    }
    writeFileSync(filePath, `${JSON.stringify(slice)}\n`, 'utf8');
  }
  // The clock is not a service, so it gets its own file beside them rather than
  // a place in the service list the diff walks. A branch reloaded from disk
  // reaches the same `request.time` verdict the branch reached in memory.
  writeFileSync(
    join(dir, stateDir, CLOCK_FILE),
    `${JSON.stringify(state.clock ?? wallClockState())}\n`,
    'utf8',
  );
  writeFileSync(join(dir, stateDir, FIRESTORE_ENCODING_FILE), `${JSON.stringify(state.firestoreEncoding ?? null)}\n`, 'utf8');
}

/** Older branch directories contain unencoded maps and have no encoding file. */
function readFirestoreEncoding(dir: string, stateDir: string): FullSandboxState['firestoreEncoding'] {
  const path = join(dir, stateDir, FIRESTORE_ENCODING_FILE);
  const hasNoEncoding = !existsSync(path);
  if (hasNoEncoding) return undefined;
  const encoding: unknown = JSON.parse(readFileSync(path, 'utf8'));
  const isLegacyState = encoding === null;
  if (isLegacyState) return undefined;
  const isSupported = encoding === DOC_VALUE_ENCODING;
  if (isSupported) return encoding;
  throw new Error('Unsupported Firestore value encoding in branch state.');
}

/** Read one service's slice back, or null when the branch directory has no such file. */
function readSandboxService(dir: string, stateDir: string, service: SandboxService): unknown {
  const path = stateServicePath(dir, stateDir, service);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** The clock one state directory carries, or the wall clock when it has none. */
function readClock(dir: string, stateDir: string): SandboxClockState {
  const path = join(dir, stateDir, CLOCK_FILE);
  if (!existsSync(path)) return wallClockState();
  return JSON.parse(readFileSync(path, 'utf8')) as SandboxClockState;
}

/** One full state a branch directory carries, under `base/` or under `state/`. */
function readState(dir: string, stateDir: string): FullSandboxState {
  const state: FullSandboxState = {
    clock: readClock(dir, stateDir),
    firestoreEncoding: readFirestoreEncoding(dir, stateDir),
    firestore: (readSandboxService(dir, stateDir, 'firestore') ?? {}) as FullSandboxState['firestore'],
    database: readSandboxService(dir, stateDir, 'database') as FullSandboxState['database'],
    storage: (readSandboxService(dir, stateDir, 'storage') ?? []) as FullSandboxState['storage'],
    auth: (readSandboxService(dir, stateDir, 'auth') ?? {
      users: [],
      providers: {},
    }) as FullSandboxState['auth'],
    rules: (readSandboxService(dir, stateDir, 'rules') ?? {
      firestore: '',
      database: null,
      storage: null,
    }) as FullSandboxState['rules'],
  };
  const messaging = readSandboxService(dir, stateDir, 'messaging') as FullSandboxState['messaging'] | null;
  if (messaging !== null && messaging !== undefined) state.messaging = messaging;
  const crashlytics = readSandboxService(dir, stateDir, 'crashlytics') as FullSandboxState['crashlytics'] | null;
  if (crashlytics !== null && crashlytics !== undefined) state.crashlytics = crashlytics;
  const appCheck = readSandboxService(dir, stateDir, 'app-check') as FullSandboxState['app-check'] | null;
  if (appCheck !== null && appCheck !== undefined) state['app-check'] = appCheck;
  const ai = readSandboxService(dir, stateDir, 'ai') as FullSandboxState['ai'] | null;
  if (ai !== null && ai !== undefined) state.ai = ai;
  const functions = readSandboxService(dir, stateDir, 'functions') as FullSandboxState['functions'] | null;
  if (functions !== null && functions !== undefined) state.functions = functions;
  return state;
}

/**
 * Write one branch to its own directory, replacing whatever was there. The
 * base, the current state, and the event log are all written from the branch
 * itself, so a save after an `apply` or after a write on any service records
 * exactly what the engine holds.
 */
export async function saveBranch(
  projectDir: string,
  name: string,
  branch: Branch,
  options: SaveBranchOptions,
): Promise<BranchManifest> {
  const dir = branchDirectory(projectDir, name);
  const manifest: BranchManifest = {
    format: BRANCH_FORMAT,
    created: options.created ?? new Date().toISOString(),
    base: options.base,
    eventCount: branch.events.length,
  };
  const current = await captureFullState(branch.sandbox);
  // Checked for both states before the directory exists, so a refused save writes nothing.
  for (const state of [branch.base, current]) {
    assertInlineStorageFits(inlineStorageBytes(state.storage), BRANCH_STORAGE_FILE);
  }
  mkdirSync(dir, { recursive: true });
  writeState(dir, BASE_DIRECTORY, branch.base);
  writeState(dir, STATE_DIRECTORY, current);
  writeFileSync(join(dir, EVENTS_FILE), `${JSON.stringify(branch.events)}\n`, 'utf8');
  const candidateRulesPath = join(dir, CANDIDATE_RULES_FILE);
  const hasCandidateRules = Object.keys(branch.candidateRules).length > 0;
  if (hasCandidateRules) {
    writeFileSync(candidateRulesPath, `${JSON.stringify(branch.candidateRules)}\n`, 'utf8');
  } else {
    rmSync(candidateRulesPath, { force: true });
  }
  writeFileSync(join(dir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

/** The manifest one directory holds, or null when it holds none this store wrote. */
function readManifest(dir: string): BranchManifest | null {
  const path = join(dir, MANIFEST_FILE);
  if (!existsSync(path)) return null;
  let parsed: Partial<BranchManifest>;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<BranchManifest>;
  } catch {
    return null;
  }
  if (parsed.format !== BRANCH_FORMAT) return null;
  if (typeof parsed.created !== 'string') return null;
  if (typeof parsed.base !== 'string') return null;
  if (typeof parsed.eventCount !== 'number') return null;
  return {
    format: BRANCH_FORMAT,
    created: parsed.created,
    base: parsed.base,
    eventCount: parsed.eventCount,
  };
}

/** The candidate rules one branch directory carries, empty when it carries none. */
function readCandidateRules(dir: string): BranchCandidateRules {
  const path = join(dir, CANDIDATE_RULES_FILE);
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, 'utf8')) as BranchCandidateRules;
}

/** The event log one branch directory carries. */
function readEvents(dir: string): SandboxEvent[] {
  const path = join(dir, EVENTS_FILE);
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  if (!Array.isArray(parsed)) return [];
  return parsed as SandboxEvent[];
}

/**
 * Rebuild one branch from its directory, or null when the project has no
 * branch by that name. The branch's sandbox is forked onto the stored current
 * state, and the stored base and event log are restored beside it, so a loaded
 * branch and a branch that never left memory are the same value in every
 * service rather than only in the one the event log records.
 */
export async function loadBranch(
  projectDir: string,
  name: string,
): Promise<LoadedBranch | null> {
  const dir = branchDirectory(projectDir, name);
  const manifest = readManifest(dir);
  if (manifest === null) return null;
  const forked = await fork(readState(dir, STATE_DIRECTORY));
  const branch: Branch = {
    sandbox: forked.sandbox,
    candidateRules: readCandidateRules(dir),
    base: readState(dir, BASE_DIRECTORY),
    events: readEvents(dir),
    discarded: false,
  };
  return { name, branch, manifest };
}

/**
 * Every branch the project holds, ordered by name. A directory that carries no
 * manifest this store wrote is skipped rather than failing the listing, so an
 * unrelated file under the branch directory does not take the listing down.
 */
export function listBranches(projectDir: string): BranchListing[] {
  const root = join(projectDir, BRANCH_STORE_RELATIVE);
  if (!existsSync(root)) return [];
  const listed: BranchListing[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (!BRANCH_NAME_PATTERN.test(entry.name)) continue;
    const manifest = readManifest(join(root, entry.name));
    if (manifest === null) continue;
    listed.push({ name: entry.name, ...manifest });
  }
  return listed.sort((a, b) => a.name.localeCompare(b.name));
}

/** Remove one branch directory. Returns whether there was one to remove. */
export function removeBranch(projectDir: string, name: string): boolean {
  const dir = branchDirectory(projectDir, name);
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}
