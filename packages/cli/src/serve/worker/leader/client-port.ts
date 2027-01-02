/**
 * Reconnecting `ClientPort` for the main-thread leader host.
 *
 * Reuses the hosted client's ADR-0019 delivery and restore machinery
 * (`createHeldMessages`, `settleInFlightAtDrop`, `failInFlightStreams`,
 * `runSessionRestorePass`, `replayResumedSubscriptions`) so leader handover
 * keeps one logical SDK port, restores per-port Auth sessions, and resubscribes
 * live Firestore and RTDB listeners without reloading surviving pages.
 */

import { FirebaseError } from 'pyric/app';
import { randomUuid } from 'pyric/sandbox/internal';
import type { InboundMessage, OutboundMessage } from '../protocol.js';
import {
  _pending,
  failInFlightStreams,
  forgetOnDisconnectCalls,
  nextId,
  reissuePendingRequests,
  rejectPendingRequests,
  wirePort,
} from '../client/core.js';
import { endFailedPort } from '../client/disconnect.js';
import type { ClientPort } from '../client/handles.js';
import { createHeldMessages } from '../client/held-messages.js';
import { settleInFlightAtDrop } from '../client/in-flight-at-drop.js';
import { closeSendOrder, waitsToSend } from '../client/send-order.js';
import { replayResumedSubscriptions, runSessionRestorePass } from '../client/session-restore.js';
import {
  LEADER_NAMESPACE,
  LEADER_PROTOCOL_VERSION,
  createSequenceGate,
  isLeaderEnvelope,
  makeDataEvent,
  type BroadcastChannelLike,
  type BroadcastMessageEventLike,
  type LeaderEnvelope,
  type LeaderIdentity,
  type SequenceGate,
} from './protocol.js';
import type { LocalLeaderLink } from './scope.js';

const LEADER_LOST =
  'The leader sandbox changed before replying. Requests already sent may have completed; check state before retrying.';
const LEADER_CLOSED = 'The leader sandbox connection is closed.';
const ENVELOPE_HEADER = { v: LEADER_PROTOCOL_VERSION, ns: LEADER_NAMESPACE } as const;
const INITIAL_DISCOVER_MS = 100;
const MAX_DISCOVER_MS = 1_000;

export type LeaderConnectionState =
  | 'connecting'
  | 'restoring'
  | 'attached'
  | 'interrupted'
  | 'closed';

export interface LeaderClientPortOptions {
  readonly clientId: string;
  readonly channel?: BroadcastChannelLike;
  readonly existingPort?: ClientPort;
  /** Whether rules denials POST to `/__pyric/denials` (default `false`). */
  readonly relayDenials?: boolean;
  readonly maxBufferedFrames?: number;
  readonly onConnectionChange?: (state: LeaderConnectionState, leader: LeaderIdentity | null) => void;
  readonly onLeaderRetired?: (epoch: string) => void;
  readonly onError?: (error: unknown) => void;
}

export interface LeaderClientPortHandle {
  readonly port: ClientPort;
  readonly ready: Promise<void>;
  state(): LeaderConnectionState;
  currentLeader(): LeaderIdentity | null;
  highestTerm(): number;
  /** Bind directly to a local main-thread scope (when elected leader or in-page). */
  attachLocal(identity: LeaderIdentity, link: LocalLeaderLink, options?: { force?: boolean }): boolean;
  /** Stop listening and sending on the `BroadcastChannel` (used on in-page fallback). */
  detachChannel(): void;
  /** Send a `discover` ping immediately (for example after `pageshow`). */
  discover(): void;
  close(): void;
}

interface PendingAttach {
  readonly identity: LeaderIdentity;
  readonly sessionId: string;
}

interface ActiveAttachment {
  readonly identity: LeaderIdentity;
  readonly sessionId: string;
  readonly local: LocalLeaderLink | null;
  readonly inboundGate: SequenceGate<OutboundMessage> | null;
  outSeq: number;
  draining: boolean;
}

function isRetiringRefusal(message: OutboundMessage): message is Extract<OutboundMessage, { t: 'res' }> {
  if (message.t !== 'res' || message.ok) return false;
  return message.error?.code === 'pyric/worker-retiring';
}

function isReplyBearing(message: InboundMessage): message is Extract<InboundMessage, { t: 'op' | 'tool' | 'method' }> {
  return message.t === 'op' || message.t === 'tool' || message.t === 'method';
}

/** Create and wire a {@link ClientPort} that tracks the active main-thread leader. */
export function createLeaderClientPort(
  options: LeaderClientPortOptions,
): LeaderClientPortHandle {
  const clientId = options.clientId;
  let channel: BroadcastChannelLike | undefined = options.channel;
  let state: LeaderConnectionState = 'connecting';
  let active: ActiveAttachment | null = null;
  let pendingAttach: PendingAttach | null = null;
  let highestTerm = 0;
  let attachCounter = 0;
  let hasEverAttached = false;
  let appConfig: Extract<InboundMessage, { t: 'appConfig' }> | undefined;
  let discoverTimer: ReturnType<typeof setTimeout> | null = null;
  let discoverAttempt = 0;
  const retiringReissued: InboundMessage[] = [];
  const departedLeaders = new Set<string>();
  const connectionListeners = new Set<(connected: boolean) => void>();

  let readySettled = false;
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  // Avoid unhandled rejections when a caller disposes before awaiting `ready`.
  ready.catch(() => undefined);

  const settleReadyOk = (): void => {
    if (readySettled) return;
    readySettled = true;
    resolveReady();
  };

  const settleReadyErr = (error: Error): void => {
    if (readySettled) return;
    readySettled = true;
    rejectReady(error);
  };

  const postEnvelope = (envelope: LeaderEnvelope): void => {
    if (channel === undefined) return;
    try {
      channel.postMessage(envelope);
    } catch (error) {
      options.onError?.(error);
    }
  };

  const clearDiscover = (): void => {
    if (discoverTimer === null) return;
    clearTimeout(discoverTimer);
    discoverTimer = null;
  };

  const notifyState = (): void => {
    const leader = active === null ? null : active.identity;
    options.onConnectionChange?.(state, leader);
    const connected = state === 'attached';
    for (const listener of [...connectionListeners]) {
      listener(connected);
    }
  };

  const isCurrent = (attachment: ActiveAttachment): boolean =>
    state !== 'closed' && active === attachment;

  const postAttach = (leaderId: string, sessionId: string): void => {
    postEnvelope({ ...ENVELOPE_HEADER, kind: 'attach', leaderId, clientId, sessionId });
  };

  const postToHost = (attachment: ActiveAttachment, message: InboundMessage): void => {
    attachment.outSeq += 1;
    postEnvelope({
      ...ENVELOPE_HEADER,
      kind: 'to-host',
      leaderId: attachment.identity.leaderId,
      clientId,
      sessionId: attachment.sessionId,
      seq: attachment.outSeq,
      message,
    });
  };

  const sendOn = (attachment: ActiveAttachment, message: InboundMessage): void => {
    if (!isCurrent(attachment)) throw new FirebaseError('unavailable', LEADER_LOST);
    if (attachment.local !== null) {
      attachment.local.send(message);
      return;
    }
    postToHost(attachment, message);
  };

  const deliver = (message: OutboundMessage): void => {
    port.onmessage?.(makeDataEvent(message));
  };

  const port: ClientPort = Object.assign(options.existingPort ?? {}, {
    onmessage: options.existingPort?.onmessage ?? null,
    relayDenials: options.relayDenials ?? false,
    postMessage(message: InboundMessage): void {
      if (state === 'closed') {
        throw new FirebaseError('unavailable', LEADER_CLOSED);
      }
      if (message.t === 'appConfig') {
        appConfig = message;
      }
      const canSendNow = state === 'attached' && active !== null && !active.draining;
      if (!canSendNow) {
        if (message.t === 'disconnect') {
          held.drop();
          deliver({ t: 'res', id: message.id, ok: true, value: undefined });
          return;
        }
        if (isReplyBearing(message) && !_pending.has(message.id)) return;
        held.hold(message);
        return;
      }
      sendOn(active!, message);
    },
    start(): void {
      // Delivery begins as soon as the leader attaches.
    },
    withdrawSubscription(subId: string): boolean {
      return held.forgetSubscription(subId);
    },
    observeConnection(listener: (connected: boolean) => void): () => void {
      connectionListeners.add(listener);
      queueMicrotask(() => {
        if (connectionListeners.has(listener)) {
          listener(state === 'attached');
        }
      });
      return () => {
        connectionListeners.delete(listener);
      };
    },
    close(): void {
      closePort();
    },
  } satisfies ClientPort);

  const held = createHeldMessages(port);

  const sendDiscover = (force = false): void => {
    if (state === 'closed' || channel === undefined) return;
    if (active !== null && active.local !== null && !active.draining) return;
    if (!force && active !== null && !active.draining) return;
    if (pendingAttach !== null) {
      postAttach(pendingAttach.identity.leaderId, pendingAttach.sessionId);
    }
    postEnvelope({ ...ENVELOPE_HEADER, kind: 'discover', clientId });
  };

  const scheduleDiscover = (): void => {
    clearDiscover();
    if (state === 'closed' || channel === undefined || active !== null) return;
    const delay = Math.min(MAX_DISCOVER_MS, INITIAL_DISCOVER_MS * 2 ** Math.min(discoverAttempt, 4));
    discoverAttempt += 1;
    discoverTimer = setTimeout(() => {
      discoverTimer = null;
      sendDiscover();
      scheduleDiscover();
    }, delay);
  };

  const interruptActive = (scheduleNext: boolean): void => {
    if (state === 'closed') return;
    const previous = active;
    active = null;
    pendingAttach = null;
    if (previous !== null) {
      previous.inboundGate?.clear();
      previous.local?.close();
    }
    state = hasEverAttached ? 'interrupted' : 'connecting';
    notifyState();

    // Re-hold ops the retiring leader explicitly refused before executing, in
    // their original issue order, then settle any earlier sent ops via ADR-0019.
    const refused = retiringReissued.splice(0);
    if (refused.length > 0) {
      held.holdAgain(refused);
    }
    if (previous !== null) {
      const lost = new FirebaseError('unavailable', LEADER_LOST);
      settleInFlightAtDrop(
        port,
        held,
        lost,
        (id) => !held.holdsRequest(id) && !waitsToSend(port, id),
      );
      failInFlightStreams(port, lost, (subId) =>
        held.holdsSubscription({ t: 'unsub', subId }),
      );
    }
    if (scheduleNext) {
      discoverAttempt = 0;
      scheduleDiscover();
    }
  };

  const handleOutbound = (attachment: ActiveAttachment, message: OutboundMessage): void => {
    if (!isCurrent(attachment)) return;
    if (isRetiringRefusal(message)) {
      attachment.draining = true;
      const reissued = reissuePendingRequests([message.id]);
      if (reissued.length > 0) {
        retiringReissued.push(...reissued);
        return;
      }
      // Non-op frames (such as tool/method) are not reissued by core.
      deliver(message);
      return;
    }
    if (message.t === 'runtime-reload') {
      departedLeaders.add(attachment.identity.leaderId);
      options.onLeaderRetired?.(message.epoch);
      interruptActive(true);
      return;
    }
    deliver(message);
  };

  const finishAttachment = async (
    attachment: ActiveAttachment,
    isReattach: boolean,
  ): Promise<void> => {
    const postMessage = (message: InboundMessage): void => sendOn(attachment, message);
    const replay = (message: InboundMessage): void => {
      if (held.holdsSubscription(message)) return;
      postMessage(message);
    };

    try {
      if (isReattach) {
        const completed = await runSessionRestorePass({
          port,
          appConfig,
          fromPriorHost: true,
          postMessage,
          replay,
          isCurrentConnection: () => isCurrent(attachment),
          onRestoringState: (nextState) => {
            state = nextState;
            notifyState();
          },
        });
        if (!completed || !isCurrent(attachment)) return;
      }
    } catch (error) {
      if (!isCurrent(attachment)) return;
      options.onError?.(error);
      interruptActive(true);
      return;
    }

    if (!isCurrent(attachment)) return;
    clearDiscover();
    discoverAttempt = 0;
    state = 'attached';
    hasEverAttached = true;
    replayResumedSubscriptions({
      port,
      held,
      appConfig,
      fromPriorHost: isReattach,
      isResume: isReattach,
      restoredSession: isReattach,
      needsMessagingRestore: false,
      postMessage,
      replay,
    });
    notifyState();
    settleReadyOk();
  };

  const onChannelMessage = (event: BroadcastMessageEventLike): void => {
    if (state === 'closed') return;
    const envelope = event.data;
    if (!isLeaderEnvelope(envelope)) return;

    if (envelope.kind === 'leader-ready') {
      if (envelope.term < highestTerm || departedLeaders.has(envelope.leaderId)) return;
      if (active !== null && active.identity.leaderId === envelope.leaderId) return;
      if (pendingAttach !== null && pendingAttach.identity.leaderId === envelope.leaderId) return;
      if (envelope.term === highestTerm && active !== null) return;

      if (active !== null) interruptActive(false);
      if (envelope.term > highestTerm) departedLeaders.clear();
      highestTerm = envelope.term;
      const sessionId = randomUuid();
      const identity = { leaderId: envelope.leaderId, epoch: envelope.epoch, term: envelope.term };
      pendingAttach = { identity, sessionId };
      discoverAttempt = 0;
      postAttach(envelope.leaderId, sessionId);
      scheduleDiscover();
      return;
    }

    if (envelope.kind === 'attach-ack') {
      if (envelope.clientId !== clientId) return;
      const pending = pendingAttach;
      if (pending === null) return;
      if (pending.identity.leaderId !== envelope.leaderId || pending.sessionId !== envelope.sessionId) {
        return;
      }
      pendingAttach = null;
      let attachment: ActiveAttachment | null = null;
      const inboundGate = createSequenceGate<OutboundMessage>(
        (message) => {
          if (attachment !== null) handleOutbound(attachment, message);
        },
        {
          maxBuffered: options.maxBufferedFrames,
          onOverflow: () => {
            if (attachment === null || !isCurrent(attachment)) return;
            options.onError?.(new Error('Leader client reconnecting after outbound sequence overflow.'));
            interruptActive(true);
            sendDiscover();
          },
        },
      );
      attachment = {
        identity: pending.identity,
        sessionId: pending.sessionId,
        local: null,
        inboundGate,
        outSeq: 0,
        draining: false,
      };
      active = attachment;
      clearDiscover();
      void finishAttachment(attachment, hasEverAttached);
      return;
    }

    if (envelope.kind === 'to-client') {
      if (envelope.clientId !== clientId) return;
      const current = active;
      if (current === null || current.local !== null) return;
      if (current.identity.leaderId !== envelope.leaderId || current.sessionId !== envelope.sessionId) {
        return;
      }
      current.inboundGate?.push(envelope.seq, envelope.message);
      return;
    }

    if (envelope.kind === 'leader-leaving') {
      departedLeaders.add(envelope.leaderId);
      if (envelope.term > highestTerm) highestTerm = envelope.term;
      const matchesActive = active !== null && active.identity.leaderId === envelope.leaderId;
      const matchesPending =
        pendingAttach !== null && pendingAttach.identity.leaderId === envelope.leaderId;
      if (matchesActive || matchesPending) {
        interruptActive(true);
      }
    }
  };

  const detachChannel = (): void => {
    clearDiscover();
    if (channel === undefined) return;
    channel.removeEventListener('message', onChannelMessage);
    channel = undefined;
  };

  function closePort(): void {
    if (state === 'closed') return;
    const closing = active;
    state = 'closed';
    active = null;
    pendingAttach = null;
    retiringReissued.length = 0;
    clearDiscover();
    notifyState();
    connectionListeners.clear();

    const closedError = new FirebaseError('unavailable', LEADER_CLOSED);
    closeSendOrder(port);
    forgetOnDisconnectCalls(port);
    held.fail(closedError);
    rejectPendingRequests(port, closedError);
    endFailedPort(port, closedError);
    appConfig = undefined;
    port.restoreAuth = undefined;
    port.onmessage = null;

    if (closing !== null) {
      closing.inboundGate?.clear();
      if (closing.local !== null) {
        closing.local.close();
      } else {
        postToHost(closing, { t: 'disconnect', id: nextId() });
        postEnvelope({
          ...ENVELOPE_HEADER,
          kind: 'detach',
          leaderId: closing.identity.leaderId,
          clientId,
          sessionId: closing.sessionId,
        });
      }
    }
    detachChannel();
    settleReadyErr(closedError);
  }

  if (options.existingPort === undefined) {
    wirePort(port);
  }

  if (channel !== undefined) {
    channel.addEventListener('message', onChannelMessage);
    sendDiscover();
    scheduleDiscover();
  }

  return {
    port,
    ready,
    state: () => state,
    currentLeader: () => (active === null ? null : active.identity),
    highestTerm: () => highestTerm,
    attachLocal(identity, link, attachOptions = {}): boolean {
      const force = attachOptions.force === true;
      const stale = !force && identity.term < highestTerm;
      const duplicate = active !== null && active.identity.leaderId === identity.leaderId;
      if (state === 'closed' || stale || duplicate) {
        link.close();
        return false;
      }
      if (active !== null) interruptActive(false);
      pendingAttach = null;
      if (identity.term > highestTerm || force) {
        departedLeaders.clear();
        highestTerm = identity.term;
      }
      attachCounter += 1;
      const attachment: ActiveAttachment = {
        identity,
        sessionId: `local-${attachCounter}`,
        local: link,
        inboundGate: null,
        outSeq: 0,
        draining: false,
      };
      active = attachment;
      link.setOnMessage((message) => handleOutbound(attachment, message));
      clearDiscover();
      void finishAttachment(attachment, hasEverAttached);
      return true;
    },
    detachChannel,
    discover(): void {
      if (state === 'closed' || channel === undefined) return;
      discoverAttempt = 0;
      sendDiscover(true);
      scheduleDiscover();
    },
    close: closePort,
  };
}
