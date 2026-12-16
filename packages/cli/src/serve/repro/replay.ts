/**
 * Replay a repro file against a fresh host and report where it diverges.
 *
 * Two planes run the same host dispatch: `node`, the Node host
 * `pyric sandbox` and the Vite plugin start, with its SQLite persistence in a
 * temporary directory; and `worker`, the SharedWorker host the page runs,
 * booted through the worker's own boot path with an in-memory store. Each
 * plane starts from the repro's starting state, receives the recorded frames
 * in the recorded order, one at a time, and has its results and listener
 * events compared with the recorded ones. The report names the first
 * divergence on each plane and every frame where the two planes disagree.
 *
 * Replay is sequential: each frame is handled to completion before the next
 * is sent. A failure that depends on two ports' operations interleaving shows
 * up as a divergence at the first frame whose result differs.
 */
import { checkAppCheckToken, mintAppCheckToken } from 'pyric/sandbox/internal';
import type { AiStreamSubMessage, InboundMessage, OutboundMessage } from '../worker/protocol.js';
import { IdBindings, matchRecorded, canonical } from './compare.js';
import { cloneReproValue, isPlainObject, jwtParts, parseRepro, type ReproBase, type ReproEntry, type ReproFile } from './format.js';
import { settle, startNodePlane, startWorkerPlane, waitFor, type Plane } from './replay-planes.js';
import { isSandboxAppCheckToken } from './sanitize.js';

export type ReplayPlaneName = 'node' | 'worker';

/** The recorded operation a divergent frame answers. */
export interface ReplayOperation {
  method?: string;
  instance?: string;
  path?: string;
  subId?: string;
}

export interface ReplayDivergence {
  /** Index of the recorded entry in `entries`. */
  entry: number;
  session: string;
  kind: 'result' | 'event';
  /** The operation or listener the frame belongs to. */
  operation: ReplayOperation;
  reason: 'differs' | 'missing';
  expected: unknown;
  actual: unknown;
}

export interface ReplayPlaneReport {
  plane: ReplayPlaneName;
  ok: boolean;
  /** Recorded results and events compared. */
  checked: number;
  firstDivergence: ReplayDivergence | null;
  /** At most {@link MAX_REPORTED} divergences, in recorded order. */
  divergences: ReplayDivergence[];
}

export interface ReplayPlaneDifference {
  entry: number;
  session: string;
  kind: 'result' | 'event';
  operation: ReplayOperation;
  node: unknown;
  worker: unknown;
}

export interface ReproReplayReport {
  ok: boolean;
  planes: Partial<Record<ReplayPlaneName, ReplayPlaneReport>>;
  /** Frames where the planes produced different results. Empty with one plane. */
  planeDifferences: ReplayPlaneDifference[];
  /** Recorded changes replay cannot reproduce, such as a command that wrote state. */
  warnings: string[];
}

export interface ReplayReproOptions {
  /** Planes to replay on. Defaults to both. */
  planes?: ReplayPlaneName[];
  /** How long to wait for one recorded result or event, in milliseconds. */
  frameTimeoutMs?: number;
}

const MAX_REPORTED = 50;
const SETUP_SESSION = '__repro_setup';
const REPLAY_APP_CHECK_TTL_SECONDS = 3600;

/** Send one frame and wait for its result, or for the host to go quiet after a frame without one. */
async function sendAndWait(plane: Plane, session: string, frame: InboundMessage, timeoutMs: number): Promise<OutboundMessage | undefined> {
  plane.send(session, frame);
  const answers = frame.t === 'op' || frame.t === 'tool' || frame.t === 'method';
  let result: OutboundMessage | undefined;
  if (answers) {
    const id = frame.id;
    result = await waitFor(() => plane.received(session).find((reply) => reply.t === 'res' && reply.id === id), timeoutMs);
  }
  await settle();
  return result;
}

/** Put a plane in the starting state: data, rules, signed-in ports, visibility, and open listeners. */
async function applyBase(plane: Plane, base: ReproBase, timeoutMs: number): Promise<void> {
  let sequence = 0;
  const setup = async (session: string, frame: Record<string, unknown>): Promise<unknown> => {
    const id = `repro-setup-${++sequence}`;
    const reply = await sendAndWait(plane, session, { t: 'op', id, ...frame } as InboundMessage, timeoutMs);
    const succeeded = reply?.t === 'res' && reply.ok;
    if (!succeeded) {
      const error = reply?.t === 'res' && !reply.ok ? reply.error.message : 'no reply';
      throw new Error(`Replay could not apply the starting state (${String(frame.method)}): ${error}`);
    }
    return reply.value;
  };
  if (base.appOptions) {
    for (const session of [SETUP_SESSION, ...Object.keys(base.sessions)]) {
      plane.send(session, { t: 'appConfig', options: base.appOptions } as unknown as InboundMessage);
    }
    await settle();
  }
  await setup(SETUP_SESSION, { method: 'importState', bundle: JSON.stringify(base.checkpoint) });
  // A state import resets every instance's rules, so they are deployed again after it.
  for (const [instance, rules] of Object.entries(base.rules.database)) {
    if (rules) await setup(SETUP_SESSION, { method: 'setDatabaseRules', instance, source: rules });
  }
  for (const [instance, tree] of Object.entries(base.databaseInstances)) {
    await setup(SETUP_SESSION, { method: 'rtdb.set', instance, path: '/', value: tree, actAs: { mode: 'admin' } });
  }
  if (base.rules.firestore !== null) await setup(SETUP_SESSION, { method: 'setFirestoreRules', source: base.rules.firestore });
  else plane.clearActiveFirestoreRules();
  if (base.rules.storage !== null) await plane.deployRules('storage', base.rules.storage);
  for (const [session, identity] of Object.entries(base.sessions)) {
    if (identity.signInProvider === 'custom') {
      await setup(session, {
        method: 'auth.signInWithCustomToken',
        customToken: await plane.mintCustomToken(identity.uid, identity.customClaims),
        ...(identity.tenantId !== null ? { tenantId: identity.tenantId } : {}),
      });
    } else {
      await setup(session, {
        method: 'auth.restorePortSession',
        uid: identity.uid,
        tenantId: identity.tenantId,
        ...(identity.customClaims !== undefined ? { customClaims: identity.customClaims } : {}),
        ...(identity.signInProvider !== undefined ? { signInProvider: identity.signInProvider } : {}),
      });
    }
  }
  if (base.messaging === true && base.messagingVisibility !== undefined) {
    for (const [session, visibility] of Object.entries(base.messagingVisibility)) {
      await setup(session, {
        method: 'messaging.setVisibility',
        state: visibility.state,
        ...(visibility.recipientId !== undefined ? { recipientId: visibility.recipientId } : {}),
      });
    }
  }
  for (const [session, subscriptions] of Object.entries(base.subscriptions)) {
    for (const frame of subscriptions) plane.send(session, frame);
  }
  await settle();
}

function describe(frame: InboundMessage | undefined): ReplayOperation {
  if (!frame) return {};
  const record = frame as unknown as Record<string, unknown>;
  const operation: ReplayOperation = {};
  if (typeof record.method === 'string') operation.method = record.method;
  if (frame.t === 'tool') operation.method = `tool:${frame.name}`;
  if (frame.t === 'method') operation.method = `method:${frame.key}`;
  if (typeof record.instance === 'string') operation.instance = record.instance;
  if (typeof record.path === 'string') operation.path = record.path;
  if (frame.t === 'sub') {
    operation.subId = frame.subId;
    const target = record.target as Record<string, unknown> | string | undefined;
    if (typeof target === 'string') operation.method = `listen:${target}`;
    else if (target && typeof target === 'object') {
      if (typeof target.path === 'string') operation.path = target.path;
      if (typeof target.instance === 'string') operation.instance = target.instance;
      if (target.service === 'rtdb') operation.method = 'listen:rtdb';
      else if (target.service === 'ai') operation.method = 'listen:ai';
      else if (target.service === 'storage') operation.method = 'listen:storage';
      else operation.method = 'listen:firestore';
    }
  }
  return operation;
}

/** A frame as it is compared: the session id it travelled under dropped. */
function comparable(frame: OutboundMessage): unknown {
  const { clientSessionId: _session, ...rest } = frame;
  return cloneReproValue(JSON.parse(JSON.stringify(rest)));
}

interface PlaneRun {
  report: ReplayPlaneReport;
  /** Each compared entry's observed value, in the recording's ids. */
  observed: Map<number, unknown>;
}

/** The `session\u0000id` of every recorded operation that succeeded. */
function succeededOperations(entries: ReproEntry[]): Set<string> {
  const succeeded = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== 'out' || entry.frame.t !== 'res') continue;
    if (entry.frame.ok) succeeded.add(`${entry.session}\u0000${entry.frame.id}`);
  }
  return succeeded;
}

/** The `session\u0000subId` of every recorded subscription whose first snap was not an error. */
function succeededSubscriptions(entries: ReproEntry[]): Set<string> {
  const firstOutcome = new Map<string, boolean>();
  for (const entry of entries) {
    if (entry.kind !== 'out' || entry.frame.t !== 'snap') continue;
    const key = `${entry.session}\u0000${entry.frame.subId}`;
    if (firstOutcome.has(key)) continue;
    const isError = isPlainObject(entry.frame.value) && '__error' in entry.frame.value;
    firstOutcome.set(key, !isError);
  }
  const succeeded = new Set<string>();
  for (const [key, ok] of firstOutcome) {
    if (ok) succeeded.add(key);
  }
  return succeeded;
}

function projectIdFromAppCheckAud(aud: unknown): string {
  if (!Array.isArray(aud)) return 'pyric-sandbox';
  const entries = aud
    .filter((item): item is string => typeof item === 'string' && item.startsWith('projects/'))
    .map((item) => item.slice('projects/'.length))
    .filter((id) => id.length > 0);
  if (entries.length === 0) return 'pyric-sandbox';
  const named = entries.find((id) => !/^\d+$/.test(id));
  return named ?? entries[entries.length - 1] ?? 'pyric-sandbox';
}

async function resolveReplayAppCheckToken(
  plane: Plane,
  rawToken: string,
  redeemed: boolean,
  appCheckTokens: ReadonlyMap<string, string>,
): Promise<string> {
  const rebound = appCheckTokens.get(rawToken);
  if (rebound !== undefined) return rebound;
  if (!redeemed || !isSandboxAppCheckToken(rawToken)) return rawToken;
  const checked = await checkAppCheckToken(rawToken);
  if (!checked.ok) return rawToken;
  const now = await plane.nowMillis();
  if (typeof checked.claims.exp === 'number' && checked.claims.exp * 1000 > now) return rawToken;
  const appId = typeof checked.claims.sub === 'string' && checked.claims.sub.length > 0
    ? checked.claims.sub
    : '1:000000000000:android:pyricsandbox';
  const projectId = projectIdFromAppCheckAud(checked.claims.aud);
  const jti = typeof checked.claims.jti === 'string' && checked.claims.jti.length > 0
    ? checked.claims.jti
    : undefined;
  const minted = await mintAppCheckToken(
    { appId, projectId, ...(jti !== undefined ? { jti } : {}) },
    REPLAY_APP_CHECK_TTL_SECONDS,
    now,
  );
  return minted.token;
}

function isAiAppCheckFrame(
  frame: InboundMessage,
): frame is (
  | Extract<InboundMessage, { t: 'op'; method: 'ai.generateContent' | 'ai.countTokens' }>
  | (AiStreamSubMessage & InboundMessage)
) {
  if (frame.t === 'op') {
    return frame.method === 'ai.generateContent' || frame.method === 'ai.countTokens';
  }
  return frame.t === 'sub' && isPlainObject(frame.target) && frame.target.service === 'ai';
}

function recordAppCheckTokenBinding(
  sent: InboundMessage | undefined,
  recorded: OutboundMessage,
  actual: OutboundMessage,
  appCheckTokens: Map<string, string>,
): void {
  if (sent === undefined || sent.t !== 'op') return;
  if (sent.method !== 'appCheck.getToken' && sent.method !== 'appCheck.getLimitedUseToken') return;
  if (recorded.t !== 'res' || !recorded.ok || actual.t !== 'res' || !actual.ok) return;
  if (!isPlainObject(recorded.value) || !isPlainObject(actual.value)) return;
  if (typeof recorded.value.token === 'string' && typeof actual.value.token === 'string') {
    appCheckTokens.set(recorded.value.token, actual.value.token);
  }
}

/**
 * The frame to send for a recorded one. A fresh replay plane holds its own
 * signing key and clock, so a custom token or sandbox App Check token the
 * recording redeemed is rebound or re-minted on the plane. Tokens the
 * recording refused are sent verbatim so they are refused again.
 */
async function replayFrame(
  plane: Plane,
  frame: InboundMessage,
  redeemed: boolean,
  appCheckTokens: ReadonlyMap<string, string>,
): Promise<InboundMessage> {
  let next: InboundMessage = frame;
  if (next.t === 'op' && next.method === 'auth.signInWithCustomToken' && redeemed) {
    const asserted = jwtParts(next.customToken)?.claims;
    const uid = asserted?.uid;
    if (typeof uid === 'string') {
      const claims = asserted?.claims;
      const hasClaims = typeof claims === 'object' && claims !== null && !Array.isArray(claims);
      const customToken = await plane.mintCustomToken(uid, hasClaims ? claims as Record<string, unknown> : undefined);
      next = { ...next, customToken };
    }
  }
  if (typeof next.appCheckToken === 'string') {
    const resolved = await resolveReplayAppCheckToken(plane, next.appCheckToken, redeemed, appCheckTokens);
    if (resolved !== next.appCheckToken) {
      next = { ...next, appCheckToken: resolved };
    }
  }
  if (isAiAppCheckFrame(next) && typeof next.appCheck?.token === 'string') {
    const resolved = await resolveReplayAppCheckToken(plane, next.appCheck.token, redeemed, appCheckTokens);
    if (resolved !== next.appCheck.token) {
      next = { ...next, appCheck: { ...next.appCheck, token: resolved } };
    }
  }
  return next;
}

async function replayOn(name: ReplayPlaneName, file: ReproFile, timeoutMs: number): Promise<PlaneRun> {
  const plane = name === 'node' ? await startNodePlane(file.base) : await startWorkerPlane(file.base);
  const divergences: ReplayDivergence[] = [];
  const observed = new Map<number, unknown>();
  let checked = 0;
  let total = 0;
  try {
    await applyBase(plane, file.base, timeoutMs);
    // Frames sent while the starting state was applied are not part of the log.
    const offsets = new Map<string, number>();
    const offsetOf = (session: string): number => {
      let offset = offsets.get(session);
      if (offset === undefined) {
        offset = plane.received(session).length;
        offsets.set(session, offset);
      }
      return offset;
    };
    for (const session of new Set([
      ...Object.keys(file.base.subscriptions),
      ...Object.keys(file.base.sessions),
      ...Object.keys(file.base.messagingVisibility ?? {}),
    ])) offsetOf(session);
    const bindings = new IdBindings();
    const appCheckTokens = new Map<string, string>();
    const sentById = new Map<string, InboundMessage>();
    const subscriptionFrames = new Map<string, InboundMessage>();
    for (const [session, subs] of Object.entries(file.base.subscriptions)) {
      for (const frame of subs) if (frame.t === 'sub') subscriptionFrames.set(`${session}\u0000${frame.subId}`, frame);
    }
    const eventsSeen = new Map<string, number>();
    const succeeded = succeededOperations(file.entries);
    const succeededSubs = succeededSubscriptions(file.entries);
    for (const [index, entry] of file.entries.entries()) {
      if (entry.kind === 'rules') {
        await plane.deployRules(entry.service, entry.source, entry.instance);
        continue;
      }
      if (entry.kind === 'client') {
        await plane.disconnectClient(entry.session, entry.event);
        continue;
      }
      if (entry.kind === 'upload') {
        const uploadId = bindings.toReplay(entry.uploadId) as string;
        await plane.stageUpload(uploadId, entry.partIndex, entry.offset, Buffer.from(entry.dataB64, 'base64'));
        continue;
      }
      if (entry.kind === 'external') continue;
      if (entry.kind === 'in') {
        offsetOf(entry.session);
        const mapped = bindings.toReplay(entry.frame) as InboundMessage;
        const redeemed = ('id' in entry.frame && succeeded.has(`${entry.session}\u0000${entry.frame.id}`))
          || (entry.frame.t === 'sub' && succeededSubs.has(`${entry.session}\u0000${entry.frame.subId}`));
        const frame = await replayFrame(plane, mapped, redeemed, appCheckTokens);
        if ('id' in entry.frame) sentById.set(`${entry.session}\u0000${entry.frame.id}`, entry.frame);
        if (entry.frame.t === 'sub') subscriptionFrames.set(`${entry.session}\u0000${entry.frame.subId}`, entry.frame);
        await sendAndWait(plane, entry.session, frame, timeoutMs);
        continue;
      }
      const recorded = entry.frame;
      const offset = offsetOf(entry.session);
      let actual: OutboundMessage | undefined;
      let operation: ReplayOperation;
      let kind: 'result' | 'event';
      let sentFrame: InboundMessage | undefined;
      if (recorded.t === 'res') {
        kind = 'result';
        sentFrame = sentById.get(`${entry.session}\u0000${recorded.id}`);
        operation = describe(sentFrame);
        const wasSent = sentFrame !== undefined;
        // A result for an operation sent before the log began has nothing to compare against.
        if (!wasSent) continue;
        actual = await waitFor(() => plane.received(entry.session).slice(offset).find((reply) => reply.t === 'res' && reply.id === recorded.id), timeoutMs);
      } else if (recorded.t === 'snap') {
        kind = 'event';
        const key = `${entry.session}\u0000${recorded.subId}`;
        operation = describe(subscriptionFrames.get(key));
        const position = eventsSeen.get(key) ?? 0;
        eventsSeen.set(key, position + 1);
        actual = await waitFor(() => plane.received(entry.session).slice(offset)
          .filter((event) => event.t === 'snap' && event.subId === recorded.subId)[position], timeoutMs);
      } else {
        continue;
      }
      total++;
      const expected = comparable(recorded);
      if (actual === undefined) {
        observed.set(index, { missing: true });
        if (divergences.length < MAX_REPORTED) {
          divergences.push({ entry: index, session: entry.session, kind, operation, reason: 'missing', expected, actual: null });
        }
        continue;
      }
      checked++;
      recordAppCheckTokenBinding(sentFrame, recorded, actual, appCheckTokens);
      const comparison = matchRecorded(expected, comparable(actual), bindings);
      observed.set(index, comparison.observed);
      const differs = !comparison.matches;
      if (differs && divergences.length < MAX_REPORTED) {
        divergences.push({ entry: index, session: entry.session, kind, operation, reason: 'differs', expected, actual: comparison.observed });
      }
    }
  } finally {
    await plane.close();
  }
  return {
    report: { plane: name, ok: divergences.length === 0 && checked === total, checked, firstDivergence: divergences[0] ?? null, divergences },
    observed,
  };
}

/** Recorded changes the replay cannot make. */
function warningsFor(file: ReproFile): string[] {
  const warnings: string[] = [];
  const external = file.entries.filter((entry): entry is Extract<ReproEntry, { kind: 'external' }> => entry.kind === 'external');
  for (const entry of external) {
    warnings.push(`'${entry.name}' changed state outside the application's connections at ${new Date(entry.at).toISOString()}; replay does not run it.`);
  }
  if (file.truncated) warnings.push('The log is bounded and older entries were dropped; replay starts from the oldest starting state the file keeps.');
  return warnings;
}

/**
 * Replay a repro file on a fresh Node host and a fresh worker host, and report
 * the first divergence from the recording on each and every difference
 * between them. Accepts a parsed file or its JSON value.
 */
export async function replayRepro(repro: ReproFile | unknown, options: ReplayReproOptions = {}): Promise<ReproReplayReport> {
  const file = parseRepro(repro);
  const planes = options.planes ?? ['node', 'worker'];
  const timeoutMs = options.frameTimeoutMs ?? 2000;
  const runs: Partial<Record<ReplayPlaneName, PlaneRun>> = {};
  for (const plane of planes) runs[plane] = await replayOn(plane, file, timeoutMs);
  const planeDifferences: ReplayPlaneDifference[] = [];
  const node = runs.node;
  const worker = runs.worker;
  if (node && worker) {
    for (const [index, entry] of file.entries.entries()) {
      if (entry.kind !== 'out') continue;
      const fromNode = node.observed.get(index);
      const fromWorker = worker.observed.get(index);
      const bothCompared = node.observed.has(index) || worker.observed.has(index);
      const differs = bothCompared && canonical(fromNode) !== canonical(fromWorker);
      if (differs && planeDifferences.length < MAX_REPORTED) {
        const divergence = node.report.divergences.find((item) => item.entry === index)
          ?? worker.report.divergences.find((item) => item.entry === index);
        planeDifferences.push({
          entry: index, session: entry.session, kind: entry.frame.t === 'res' ? 'result' : 'event',
          operation: divergence?.operation ?? {}, node: fromNode ?? null, worker: fromWorker ?? null,
        });
      }
    }
  }
  const reports: Partial<Record<ReplayPlaneName, ReplayPlaneReport>> = {};
  for (const [plane, run] of Object.entries(runs)) reports[plane as ReplayPlaneName] = run.report;
  const ok = Object.values(reports).every((report) => report.ok) && planeDifferences.length === 0;
  return { ok, planes: reports, planeDifferences, warnings: warningsFor(file) };
}
