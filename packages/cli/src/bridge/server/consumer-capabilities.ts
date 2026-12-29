import {
  DOC_VALUE_ENCODING_CAPABILITY,
  RTDB_SNAPSHOT_ENCODING_CAPABILITY,
  type WorkerOpPayload,
  type WorkerSubPayload,
} from '../protocol.js';
import {
  isRtdbSub,
  RTDB_SNAPSHOT_ENCODING,
  type InboundMessage,
  type ResponseRtdbSnapshotEncoding,
  type SubMessage,
} from '../../serve/worker/protocol.js';
import {
  DOC_VALUE_ENCODING,
  type FirestoreSubMessage,
  type ResponseDocValueEncoding,
} from '../../serve/worker/protocol/firestore.js';

/** Resolve the Firestore response encoding a consumer negotiated at attach. */
export function resolveConsumerDocEncoding(
  capabilities: readonly string[] | undefined,
): ResponseDocValueEncoding {
  if (capabilities !== undefined && capabilities.includes(DOC_VALUE_ENCODING_CAPABILITY)) {
    return DOC_VALUE_ENCODING;
  }
  return 'legacy';
}

/** Resolve the RTDB snapshot wire encoding a consumer negotiated at attach. */
export function resolveConsumerRtdbEncoding(
  capabilities: readonly string[] | undefined,
): ResponseRtdbSnapshotEncoding {
  if (capabilities !== undefined && capabilities.includes(RTDB_SNAPSHOT_ENCODING_CAPABILITY)) {
    return RTDB_SNAPSHOT_ENCODING;
  }
  return 'legacy';
}

/** Stamp bridge-owned session and encoding metadata onto a relayed worker op. */
export function stampWorkerOpPayload(
  op: WorkerOpPayload,
  docValueEncoding: ResponseDocValueEncoding,
  rtdbSnapshotEncoding: ResponseRtdbSnapshotEncoding = 'legacy',
): WorkerOpPayload {
  return { ...op, resumeSession: true, docValueEncoding, rtdbSnapshotEncoding };
}

/** Stamp bridge-owned session and encoding metadata onto a relayed worker sub. */
export function stampWorkerSubPayload(
  sub: WorkerSubPayload,
  docValueEncoding: ResponseDocValueEncoding,
  rtdbSnapshotEncoding: ResponseRtdbSnapshotEncoding = 'legacy',
): WorkerSubPayload {
  return { ...sub, resumeSession: true, docValueEncoding, rtdbSnapshotEncoding };
}

function isFirestoreSubMessage(message: SubMessage): message is FirestoreSubMessage {
  return (
    typeof message.target === 'object' &&
    message.target !== null &&
    '__ref' in message.target
  );
}

/** Stamp bridge-owned host-admission and encoding metadata onto a worker-port frame. */
export function stampWorkerPortMessage(
  message: InboundMessage,
  context: {
    docValueEncoding: ResponseDocValueEncoding;
    rtdbSnapshotEncoding?: ResponseRtdbSnapshotEncoding;
    attachedFromPriorHost: boolean;
    verifiedCurrentHost: boolean;
  },
): InboundMessage {
  const rtdbSnapshotEncoding = context.rtdbSnapshotEncoding ?? 'legacy';
  if (message.t === 'appConfig') {
    if (context.attachedFromPriorHost) return { ...message, fromPriorHost: true };
    if (context.verifiedCurrentHost) return { ...message, hostVerified: true };
    return message;
  }
  if (message.t === 'op') {
    return { ...message, docValueEncoding: context.docValueEncoding, rtdbSnapshotEncoding };
  }
  if (message.t === 'sub' && isFirestoreSubMessage(message)) {
    return { ...message, docValueEncoding: context.docValueEncoding };
  }
  if (message.t === 'sub' && isRtdbSub(message)) {
    return { ...message, rtdbSnapshotEncoding };
  }
  return message;
}
