/**
 * Inbound frame validation for the lean main-thread leader host.
 *
 * Reuses the worker's canonical operation and subscription argument validators
 * while omitting live-mode `observe`/`unobserved` and agent-bridge
 * `tool`/`method` decoders (which are not served by the lean host and are
 * refused cleanly with `unimplemented`).
 */

import { validateAuthState } from 'pyric/sandbox';
import type { PortLike } from '../host-context.js';
import {
  DOC_VALUE_ENCODING,
  RTDB_SNAPSHOT_ENCODING,
  type OutboundMessage,
} from '../protocol.js';
import { assertOperationArguments } from '../inbound-validation/operation-arguments.js';
import { assertSubscription } from '../inbound-validation/subscription.js';
import {
  isMessageRecord,
  requireOptionalBoolean,
  requireOptionalString,
  requireRecord,
  requireShape,
  requireString,
} from '../inbound-validation/fields.js';

function assertLeanInboundFields(message: Record<string, unknown>): void {
  requireOptionalString(message.clientSessionId, 'clientSessionId');
  requireOptionalBoolean(message.resumeSession, 'resumeSession');
  requireOptionalString(message.appCheckToken, 'appCheckToken');
  const encoding = message.docValueEncoding;
  if (encoding !== undefined) {
    requireShape(encoding === DOC_VALUE_ENCODING || encoding === 'legacy', 'docValueEncoding');
  }
  const rtdbEncoding = message.rtdbSnapshotEncoding;
  if (rtdbEncoding !== undefined) {
    requireShape(rtdbEncoding === RTDB_SNAPSHOT_ENCODING || rtdbEncoding === 'legacy', 'rtdbSnapshotEncoding');
  }
  const lens = message.actAs;
  if (lens !== undefined) {
    requireRecord(lens, 'actAs');
    switch (lens.mode) {
      case 'admin':
      case 'anon':
      case 'app-session':
        break;
      case 'as':
        validateAuthState(lens);
        break;
      default:
        requireShape(false, 'actAs.mode');
    }
  }
  switch (message.t) {
    case 'op':
      requireString(message.id, 'id');
      requireString(message.method, 'method');
      assertOperationArguments(message);
      return;
    case 'sub':
      requireString(message.subId, 'subId');
      assertSubscription(message);
      return;
    case 'unsub':
      requireString(message.subId, 'subId');
      return;
    case 'disconnect':
      requireString(message.id, 'id');
      return;
    case 'appConfig':
      requireRecord(message.options, 'options');
      requireOptionalBoolean(message.fromPriorHost, 'fromPriorHost');
      requireOptionalBoolean(message.hostVerified, 'hostVerified');
      requireOptionalString(message.origin, 'origin');
      requireOptionalString(message.tabId, 'tabId');
      requireOptionalString(message.clientId, 'clientId');
      return;
    case 'clock-subscribe':
      return;
    case 'tool':
    case 'method':
    case 'observe':
    case 'unobserved':
      // Let `lean-dispatch` answer with `unimplemented` once `id` is validated.
      requireString(message.id, 'id');
      return;
    default:
      requireShape(false, 't');
  }
}

/** Refuse malformed inbound frames before routing or queueing them on the lean host. */
export function refuseInvalidLeanInboundMessage(port: PortLike, message: unknown): boolean {
  if (!isMessageRecord(message)) return true;
  try {
    assertLeanInboundFields(message);
    return false;
  } catch (cause) {
    const text = cause instanceof Error ? cause.message : 'Invalid sandbox message.';
    const error = { code: 'invalid-argument', message: text };
    let reply: OutboundMessage | undefined;
    if (message.t === 'sub' && typeof message.subId === 'string') {
      reply = { t: 'snap', subId: message.subId, value: { __error: error } };
    } else if (typeof message.id === 'string') {
      reply = { t: 'res', id: message.id, ok: false, error };
    }
    if (reply !== undefined) {
      if (typeof message.clientSessionId === 'string') {
        reply.clientSessionId = message.clientSessionId;
      }
      port.postMessage(reply);
    }
    return true;
  }
}
