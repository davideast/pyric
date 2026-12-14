import {
  callerSource, EventHistory, isProductionServed, messagingRequestsLine, OBSERVATION_HISTORY_LIMITS, observedMethod, productionVerdict, storageGsPath,
} from 'pyric/sandbox/internal';
import type { AiRequestObservation, CallerSource } from 'pyric/sandbox/internal';
/**
 * The chip's Traffic view: what the page just asked the sandbox for, and what
 * Security Rules said about it.
 *
 * No new protocol operation is needed for this. The page already delivers every
 * sandbox event to the chip -- the same stream the Listeners mode folds -- and
 * each request, service operation, and listener attach in it already carries a
 * canonical Rules disposition. This module projects that stream into the one
 * row shape Traffic draws and keeps a bounded tail of it, so a long-running
 * page costs a fixed amount of memory.
 *
 * The verdict is coarse on purpose. A developer reading Traffic wants to know
 * which line went wrong; the full disposition, the rule that matched, and the
 * payload are Studio's job, which is where a row's click goes.
 */
import type { EventCaller, EventProvenance, ObservedCall, ObservedProduction, ProductionOutcome, SandboxEvent, RulesDisposition } from 'pyric/sandbox';
import { toOperationRecord } from 'pyric/sandbox';
import { captureIndexQuery, captureDatabaseIndexQuery, type ServiceIndexQuery } from 'pyric/sandbox/internal';
import {
  readDeployedRulesEventDetail,
  type DeployedRulesEventDetail,
} from '../observed-session/deployed-rules-wire.js';

/** One line of the Traffic view. */
export interface ChipRequest {
  aiRequest?: AiRequestObservation;
  /** The sandbox event's own id, which is also Studio's filter for the row. */
  id: string;
  /** Wall-clock at the request, ms since epoch. */
  at: number;
  /** The service, or `null` for a failure that names no call. */
  service: string | null;
  /** The method, or `null` for a failure that names no call. */
  method: string | null;
  /** The target, or `null` when the operation names none. */
  path: string | null;
  /** What names the row when there is no call to name it. */
  label?: string | null;
  /**
   * `denied` is a Rules verdict, `error` any other failure the sandbox raised
   * against the same call, `ok` everything that went through.
   */
  verdict: 'ok' | 'denied' | 'error' | 'unsupported';
  /** Identity is context, never an explanation of the rules decision. */
  identity: string | null;
  rulesEvidence?: Extract<SandboxEvent, { kind: 'request' }>['rulesEvidence'];
  rules?: RulesDisposition;
  evidenceExpired?: boolean;
  indexQuery?: ServiceIndexQuery;
  indexFailure?: boolean;
  /**
   * Who sent the request, as this page reads it. Absent on a row only this
   * page could have made: one from an in-page sandbox, which no host stamps,
   * or from the page's own error feed.
   */
  source?: CallerSource;
  /** The connection the host stamped on the request's event, which a live scope reads. */
  caller?: EventCaller;
  /** The uid the request ran as, `null` signed out; absent when the event names neither. */
  auth?: { uid: string } | null;
  /**
   * What production answered, on a row production served and pyric only
   * observed. Absent on every row the sandbox served. On such a row
   * `verdict` is production's: `denied` for `permission-denied`.
   */
  production?: ProductionOutcome;
  /**
   * What the local rules files said about a call production served, present
   * only when they disagree with production's allow or deny. An agreeing
   * verdict, or one the host could not decide, leaves the row as it was.
   */
  localDrift?: LocalDrift;
  /**
   * The local rules' verdict on a call production served, agreeing or not,
   * with the rule context it carries; `unevaluated` names the data it needed.
   */
  local?: LocalVerdict;
  /**
   * Deployed Security Rules evaluation summary when opted in (`--deployed-rules`
   * / `deployedRules: true`), distinguishing `deployed` vs `local` source and drift.
   */
  deployedRules?: DeployedRulesEventDetail;
}

type LocalVerdict = NonNullable<ObservedProduction['local']>;
/** A local verdict that disagrees with production's: the local answer and the rule that decided it. */
type LocalDrift = Extract<LocalVerdict, { result: 'allow' | 'deny' }>;

/** The local verdict on `production` when it disagrees with production's answer. */
function localDriftOf(production: ObservedProduction): LocalDrift | undefined {
  const local = production.local;
  const isDrift = local !== undefined && local.result !== 'unevaluated' && local.drift === true;
  if (!isDrift) return undefined;
  // The trace/service details ride on `rulesEvidence` / `local`; drift keeps the verdict only.
  const { trace: _trace, rtdb: _rtdb, storage: _storage, ...verdict } = local;
  return structuredClone(verdict);
}

/** The local verdict a live row keeps; a decided verdict's trace rides as the row's `rulesEvidence`. */
function localVerdictOf(local: LocalVerdict | undefined): LocalVerdict | undefined {
  if (local === undefined) return undefined;
  if (local.result === 'unevaluated') return structuredClone(local);
  const { trace: _trace, ...rest } = local;
  return structuredClone(rest);
}

/** Which requests Traffic lists: this page's own, or everything the sandbox received. */
export type TrafficScope = 'page' | 'all';

/**
 * Whether a row is this page's own request. An event no host stamped stays
 * here too: on a host that is a listener's later delivery, which this page's
 * view showed before sources were labelled.
 */
export function isPageRequest(request: ChipRequest): boolean {
  return request.source === undefined || request.source === 'page' || request.source === 'unknown';
}

/** The rows a scope lists. */
export function requestsInScope(requests: readonly ChipRequest[], scope: TrafficScope): ChipRequest[] {
  return scope === 'all' ? [...requests] : requests.filter(isPageRequest);
}

/** The source of the request behind `event`, read by the page whose id is `viewerPageId`. */
function requestSource(event: SandboxEvent, viewerPageId: string | undefined): CallerSource | undefined {
  const caller = (event as EventProvenance).caller;
  const isInPageSandbox = caller === undefined && viewerPageId === undefined;
  if (isInPageSandbox) return undefined;
  return callerSource(caller, viewerPageId);
}

/** The uid an event ran as: `null` signed out, undefined when it names no auth. */
function eventAuth(event: SandboxEvent): { uid: string } | null | undefined {
  const auth = (event as { auth?: unknown }).auth;
  if (auth === null) return null;
  const uid = (auth as { uid?: unknown } | undefined)?.uid;
  return typeof uid === 'string' ? { uid } : undefined;
}

/** The fields a scope reads off the request's event: its source, caller and uid. */
function withSource(request: ChipRequest, event: SandboxEvent, viewerPageId: string | undefined): ChipRequest {
  const source = requestSource(event, viewerPageId);
  const caller = (event as EventProvenance).caller;
  const auth = eventAuth(event);
  return {
    ...request,
    ...(source === undefined ? {} : { source }),
    ...(caller === undefined ? {} : { caller: { ...caller } }),
    ...(auth === undefined ? {} : { auth }),
  };
}

/** Identity context for a denied request. */
function requestIdentity(event: SandboxEvent, verdict: ChipRequest['verdict']): string | null {
  if (verdict !== 'denied') return null;
  const auth = (event as { auth?: unknown }).auth;
  if (auth === null || auth === undefined) return 'signed out';
  const uid = (auth as { uid?: unknown }).uid;
  return typeof uid === 'string' ? uid : 'Signed-in user';
}

/** Shared retention ceiling; the view pages independently. */
const TRAFFIC_TAIL = OBSERVATION_HISTORY_LIMITS.maxEvents;

/** How long a failure stays the reason the panel opens on Traffic. */
export const RECENT_FAILURE_MS = 60_000;

/** The spellings a denied code arrives under across the services. */
export function isPermissionDeniedCode(code: string | undefined): boolean {
  if (code === undefined) return false;
  const normalized = code.toLowerCase();
  return normalized === 'permission_denied'
    || normalized === 'permission-denied'
    || normalized === 'auth/permission-denied';
}

/**
 * The request a sandbox event stands for, or `null` when it is not one.
 *
 * A listener attach is a request: it is read once at the server and can be
 * denied like any other. The canonical projection covers the request and
 * operation families, so the attach phase is what this module adds itself -- in
 * both the canonical `listener` shape and Firestore's older `listener_attach`
 * one, because a served page can be emitting either.
 */
export function chipRequestFromEvent(event: SandboxEvent, viewerPageId?: string): ChipRequest | null {
  const request = projectRequest(event);
  return request === null ? null : withSource(request, event, viewerPageId);
}

const OBSERVED_VERDICTS = { ok: 'ok', denied: 'denied', failed: 'error' } as const;

/**
 * A row's target. A Storage row reads `gs://<bucket>/<path>`, as Studio's
 * StoragePane shows an object, and `gs://<bucket>/` for the bucket's root.
 * A Messaging row reads the requests its call made, as Studio does.
 */
function rowPath(event: SandboxEvent, path: string | undefined): string | null {
  return storageGsPath(event, path) ?? messagingRequestsLine(event) ?? path ?? null;
}

/**
 * The row for a call production served: production's answer, and the account
 * it ran as. `null` for every event the sandbox served.
 */
function observedRequest(event: SandboxEvent, rules: RulesDisposition | undefined): ChipRequest | null {
  const isOperation = event.kind === 'operation';
  if (!isOperation) return null;
  const production = event.production;
  const isObserved = production !== undefined && isProductionServed(rules);
  if (!isObserved) return null;
  const outcome = production.outcome;
  const verdict = OBSERVED_VERDICTS[productionVerdict(outcome)];
  const localDrift = localDriftOf(production);
  const local = localVerdictOf(production.local);
  const request: ChipRequest = {
    id: event.id, at: event.at, service: event.service, method: event.method,
    path: rowPath(event, event.path), verdict,
    identity: event.auth === null ? 'signed out' : event.auth.uid,
    production: { ...outcome },
    ...observedIndexFields(event, outcome),
  };
  if (localDrift !== undefined) request.localDrift = localDrift;
  if (local !== undefined) request.local = local;
  const deployedRules = readDeployedRulesEventDetail(event.detail?.deployedRules);
  if (deployedRules !== undefined) request.deployedRules = deployedRules;
  // The local rules' trace reads as a sandbox row's evidence; production still decided.
  const trace = production.local?.result === 'unevaluated' ? undefined : production.local?.trace;
  if (trace !== undefined) request.rulesEvidence = structuredClone(trace);
  const observation = event.observation;
  const ai = observation?.ai;
  if (observation === undefined || ai === undefined) return request;
  // An observed event's `at` is the call's start; the row sorts by production's answer.
  const answeredAt = observation.endedAt ?? event.at;
  const aiRequest: AiRequestObservation = {
    id: event.id, startedAt: observation.startedAt, at: answeredAt, second: Math.floor(answeredAt / 1000),
    method: event.method, status: observation.status, detail: { ...ai },
  };
  return { ...request, at: answeredAt, aiRequest };
}

/**
 * Production's `failed-precondition` for a query whose index it lacks: the
 * host read it from production's message into `detail.failure`. Any other
 * `failed-precondition` reads as a plain failure.
 */
function isMissingIndex(event: Extract<SandboxEvent, { kind: 'operation' }>, outcome: ProductionOutcome): boolean {
  if (outcome.status === 'ok') return false;
  const code = outcome.code.toLowerCase();
  const isFailedPrecondition = code === 'failed-precondition' || code.endsWith('/failed-precondition');
  return isFailedPrecondition && event.detail?.failure === 'missing-index';
}

/**
 * An observed Firestore query's index check, from the shape the page sent
 * (fields and operators, never a value), and production's missing index as
 * the index it lacked.
 */
function observedIndexFields(
  event: Extract<SandboxEvent, { kind: 'operation' }>,
  outcome: ProductionOutcome,
): Pick<ChipRequest, 'indexQuery' | 'indexFailure'> {
  const isFirestoreList = event.service === 'firestore' && observedMethod('firestore', event.method) === 'list';
  const shape = event.request?.query as ObservedCall['query'];
  const path = event.path;
  if (!isFirestoreList || shape === undefined || path === undefined) return {};
  const filters = (shape.filters ?? []).map(filter => ({ kind: 'where', ...filter }));
  const indexQuery = captureIndexQuery(path, shape.scope === 'collection-group', filters, shape.orderBy ?? []);
  return isMissingIndex(event, outcome) ? { indexQuery, indexFailure: true } : { indexQuery };
}

/** The AI rows the sandbox served, which Rates and the Sandbox tab count; production's rows are Traffic's only. */
export function sandboxAiRequests(requests: readonly ChipRequest[]): AiRequestObservation[] {
  return hostAiRequests(requests.filter(request => request.production === undefined));
}

/** Every AI row on the host, production's included: what a live host's Rates count. */
export function hostAiRequests(requests: readonly ChipRequest[]): AiRequestObservation[] {
  return requests.flatMap(request => request.aiRequest === undefined ? [] : [request.aiRequest]);
}

/**
 * RTDB emits both a canonical `listen` operation (carrying rules and query)
 * and a `listener` lifecycle event for one SDK subscription call. Keep the
 * operation row and skip the companion attach or rules-denial lifecycle row;
 * non-denial callback errors (`result: 'error'`) have no companion operation.
 */
function isCompanionRtdbListenerEvent(event: SandboxEvent): boolean {
  const isRtdbListener = event.kind === 'listener' && event.service === 'rtdb';
  if (!isRtdbListener) return false;
  if (event.phase === 'attach') return true;
  return event.phase === 'errored' && event.result === 'deny';
}

function functionsExecutionRequest(event: SandboxEvent): ChipRequest | null {
  if (event.kind !== 'service_mutation' || event.service !== 'functions' || event.op !== 'execution_finished') {
    return null;
  }
  const detail = (event.detail ?? {}) as Record<string, unknown>;
  const trigger = typeof detail.trigger === 'string' && detail.trigger.length > 0
    ? detail.trigger
    : typeof detail.function === 'string' && detail.function.length > 0
      ? detail.function
      : event.op;
  const status = detail.status;
  const verdict: ChipRequest['verdict'] = status === 'rejected' || status === 'timeout' ? 'error' : 'ok';
  const path = event.path ?? (typeof detail.path === 'string' ? detail.path : null);
  const errorLabel = typeof detail.error === 'string' && detail.error.length > 0
    ? detail.error
    : status === 'timeout'
      ? 'Function execution timed out'
      : undefined;
  return {
    id: event.id,
    at: event.at,
    service: 'functions',
    method: trigger,
    path,
    ...(errorLabel !== undefined ? { label: errorLabel } : {}),
    verdict,
    identity: null,
  };
}

function projectRequest(event: SandboxEvent): ChipRequest | null {
  if (isCompanionRtdbListenerEvent(event)) return null;
  const functionsRequest = functionsExecutionRequest(event);
  if (functionsRequest !== null) return functionsRequest;
  const record = toOperationRecord(event);
  const observed = observedRequest(event, record?.rules);
  if (observed !== null) return observed;
  if (record !== null) {
    const observation = record.observation;
    if (observation?.ai) {
      const request = aiTrafficRequest({ id: record.id, startedAt: observation.startedAt,
        at: observation.endedAt ?? event.at, second: Math.floor(event.at / 1000),
        method: record.method, status: observation.status, detail: observation.ai, response: observation.response });
      return { ...request, identity: record.auth?.uid ?? null };
    }
    let verdict: ChipRequest['verdict'] = 'ok';
    if (record.rules.kind === 'evaluated' && record.rules.verdict === 'deny') verdict = 'denied';
    if (record.rules.kind === 'not-evaluated' && record.rules.reason === 'unsupported') verdict = 'unsupported';
    if (record.rules.kind === 'not-evaluated' && record.rules.reason === 'runtime-error') verdict = 'error';
    if (record.result === 'error') verdict = 'error';
    const request: ChipRequest = {
      id: record.id, at: record.at, service: record.service,
      method: record.eventKind === 'listener' ? 'listen' : record.method,
      path: rowPath(event, record.path), verdict,
      identity: requestIdentity(event, verdict),
    };
    if (record.rules.kind !== 'evaluated') request.rules = record.rules;
    if (event.kind === 'request' && event.rulesEvidence !== undefined) {
      request.rulesEvidence = structuredClone(event.rulesEvidence);
    }
    if (event.kind === 'request' && event.rulesEvidenceExpired) request.evidenceExpired = true;
    if (event.kind === 'request' && event.method === 'list') {
      const diagnostic = event.detail?.activityQuery as {
        scope?: { kind?: string };
        filters?: unknown[];
        orderBy?: unknown[];
        aggregateFields?: unknown[];
        limitFromEnd?: unknown;
        start?: unknown;
        end?: unknown;
      } | undefined;
      if (diagnostic && Array.isArray(diagnostic.filters) && Array.isArray(diagnostic.orderBy)) {
        const aggregateFields = Array.isArray(diagnostic.aggregateFields) && diagnostic.aggregateFields.every((f) => typeof f === 'string')
          ? diagnostic.aggregateFields as string[]
          : undefined;
        request.indexQuery = captureIndexQuery(event.path, diagnostic.scope?.kind === 'collection-group', diagnostic.filters, diagnostic.orderBy, {
          ...(aggregateFields !== undefined ? { aggregateFields } : {}),
          limitToLast: diagnostic.limitFromEnd === true,
          hasCursor: (diagnostic.start !== undefined && diagnostic.start !== null) || (diagnostic.end !== undefined && diagnostic.end !== null),
        });
      }
      if (event.detail?.failure === 'missing-index' && request.verdict === 'ok') {
        request.verdict = 'error';
        request.indexFailure = true;
      }
    }
    if (event.kind === 'operation' && event.service === 'rtdb' && event.path && event.request?.query) {
      const spec = event.request.query as Parameters<typeof captureDatabaseIndexQuery>[1];
      request.indexQuery = captureDatabaseIndexQuery(event.path, spec);
      request.indexFailure = event.detail?.failure === 'missing-index';
    }
    return request;
  }
  // A live listener's attach is production's, not a sandbox listen: Traffic
  // shows its deliveries, and the Data view and monitor read the attach.
  const isObservedListener = event.kind === 'listener' && isProductionServed(event.rulesDisposition);
  if (isObservedListener) return null;
  if (event.kind === 'listener' && event.phase === 'attach') {
    return {
      id: event.id,
      at: event.at,
      service: event.service,
      method: 'listen',
      path: event.target.path ?? null,
      verdict: event.result === 'deny' ? 'denied' : 'ok',
      identity: requestIdentity(event, event.result === 'deny' ? 'denied' : 'ok'),
    };
  }
  if (event.kind === 'listener_attach' || event.kind === 'listener_errored') {
    const failed = event.kind === 'listener_errored';
    let verdict: ChipRequest['verdict'] = 'ok';
    let identityVerdict: ChipRequest['verdict'] = 'ok';
    if (failed) {
      const denied = isPermissionDeniedCode(event.error?.code);
      verdict = denied ? 'denied' : 'error';
      if (denied) identityVerdict = 'denied';
    }
    return {
      id: event.id,
      at: event.at,
      service: 'firestore',
      method: 'listen',
      path: event.target.kind === 'doc' ? event.target.path : event.target.collection,
      verdict,
      identity: requestIdentity(event, identityVerdict),
    };
  }
  return null;
}

/**
 * Traffic's rows in reading order: a denial from the last minute is what the
 * developer opened the panel for, then any other fresh failure, then everything
 * newest first. Within each of the three the newest request is on top.
 */
export function orderChipRequests(
  requests: readonly ChipRequest[],
  now: number,
): ChipRequest[] {
  const rank = (request: ChipRequest): number => {
    if (request.verdict === 'ok' || now - request.at > RECENT_FAILURE_MS) return 2;
    return request.verdict === 'denied' ? 0 : 1;
  };
  return [...requests].sort((a, b) => rank(a) - rank(b) || b.at - a.at);
}

/** The bounded tail of requests the Traffic view reads. */
export interface TrafficFeed {
  /** Every remembered request, oldest first. */
  requests(): readonly ChipRequest[];
  /** `true` when one of this page's own requests failed within the last minute. */
  failedRecently(now?: number): boolean;
  /** The id the host stamps on this page's events, once a history batch named one. */
  pageId(): string | undefined;
  omittedCount(): number;
  dispose(): void;
}

export interface TrafficFeedOptions {
  /**
   * The page's sandbox event source. The first delivery carries history, each
   * later delivery carries the events since the last one, which is the shape
   * the worker client's `subscribeEvents` and the in-page sandbox's history
   * plus `onEvent` both already have.
   */
  subscribeEvents: (callback: (events: readonly SandboxEvent[], batch?: { pageId?: string }) => void) => () => void;
  /** Called whenever the tail changed, for the panel's own rebuild. */
  onChange?: () => void;
  onRequest?: (request: ChipRequest, event: SandboxEvent) => void;
  /** How many rows to keep. */
  limit?: number;
  maxBytes?: number;
}

/** Start folding the page's sandbox events into Traffic's rows. */
export function createTrafficFeed(options: TrafficFeedOptions): TrafficFeed {
  const history = new EventHistory({
    maxEvents: options.limit ?? TRAFFIC_TAIL,
    maxBytes: options.maxBytes ?? OBSERVATION_HISTORY_LIMITS.maxBytes,
  });
  // Cache only the current retained snapshot. EventHistory replaces an event
  // when evidence expires, so its old projection leaves this cache as well.
  let projections = new Map<SandboxEvent, ChipRequest | null>();
  let cachedRequests: ChipRequest[] = [];
  let cacheSecond = -Infinity;
  let viewerPageId: string | undefined;
  const requests = (): ChipRequest[] => {
    const second = Math.floor(Date.now() / 1000);
    const isCurrentSnapshot = cacheSecond === second;
    if (isCurrentSnapshot) return cachedRequests;
    cacheSecond = second;
    const rows = new Map<string, ChipRequest>();
    const retainedProjections = new Map<SandboxEvent, ChipRequest | null>();
    for (const event of history.snapshot()) {
      const cached = projections.get(event);
      const needsProjection = cached === undefined;
      const request = needsProjection ? chipRequestFromEvent(event, viewerPageId) : cached;
      retainedProjections.set(event, request);
      const hasRequest = request !== null;
      if (hasRequest) rows.set(request.id, request);
    }
    projections = retainedProjections;
    cachedRequests = [...rows.values()];
    return cachedRequests;
  };
  const unsubscribe = options.subscribeEvents((batch, delivery) => {
    let changed = false;
    // A history batch names this page; a new name re-reads every row's source.
    const namedPageId = delivery?.pageId;
    const renamesPage = namedPageId !== undefined && namedPageId !== viewerPageId;
    if (renamesPage) {
      viewerPageId = namedPageId;
      projections = new Map();
      changed = true;
    }
    for (const event of batch) {
      const resetsSession = event.kind === 'session_boundary' && event.phase === 'reset';
      if (resetsSession) { history.clear(); changed = true; }
      const request = chipRequestFromEvent(event, viewerPageId);
      if (request) {
        changed = true;
        history.append(event);
        options.onRequest?.(request, event);
      } else {
        const closesListener = event.kind === 'listener_detach' || event.kind === 'listener_errored'
          || (event.kind === 'listener' && (event.phase === 'detach' || event.phase === 'errored'));
        const tracksRetention = closesListener || event.kind === 'observation_gap';
        if (tracksRetention) { history.append(event); changed = true; }
      }
    }
    if (changed) {
      cacheSecond = -Infinity;
      options.onChange?.();
    }
  });
  return {
    requests() {
      return requests();
    },
    failedRecently(now = Date.now()) {
      return requests().some((request) => isPageRequest(request) && request.verdict !== 'ok' && now - request.at <= RECENT_FAILURE_MS);
    },
    pageId() {
      return viewerPageId;
    },
    omittedCount() {
      const gap = history.snapshot().find(event => event.kind === 'observation_gap');
      return gap?.kind === 'observation_gap' ? gap.omittedCount : 0;
    },
    dispose() {
      unsubscribe();
      history.clear();
      projections.clear();
      cachedRequests = [];
      cacheSecond = -Infinity;
    },
  };
}

export function aiTrafficRequest(request: AiRequestObservation): ChipRequest {
  return { id: request.id, at: request.startedAt ?? request.at, service: "ai", method: request.method, path: request.detail.requestedModel, verdict: request.status === "failed" ? "error" : "ok", identity: null, aiRequest: request };
}
