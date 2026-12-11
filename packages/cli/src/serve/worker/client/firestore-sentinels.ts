import type { SentinelMarker } from '../protocol.js';
import {
  FieldValue,
  createArrayRemoveSentinel,
  createArrayUnionSentinel,
  createDeleteFieldSentinel,
  createIncrementSentinel,
  createMaximumSentinel,
  createMinimumSentinel,
  createServerTimestampSentinel,
} from 'pyric/firestore/internal/value-codec';

export function serverTimestamp(): FieldValue & SentinelMarker {
  return createServerTimestampSentinel() as unknown as FieldValue & SentinelMarker;
}

export function increment(n: number): FieldValue & SentinelMarker {
  return createIncrementSentinel(n) as unknown as FieldValue & SentinelMarker;
}

export function maximum(n: number): FieldValue & SentinelMarker {
  return createMaximumSentinel(n) as unknown as FieldValue & SentinelMarker;
}

export function minimum(n: number): FieldValue & SentinelMarker {
  return createMinimumSentinel(n) as unknown as FieldValue & SentinelMarker;
}

export function arrayUnion(...values: unknown[]): FieldValue & SentinelMarker {
  return createArrayUnionSentinel(values) as unknown as FieldValue & SentinelMarker;
}

export function arrayRemove(...values: unknown[]): FieldValue & SentinelMarker {
  return createArrayRemoveSentinel(values) as unknown as FieldValue & SentinelMarker;
}

export function deleteField(): FieldValue & SentinelMarker {
  return createDeleteFieldSentinel() as unknown as FieldValue & SentinelMarker;
}
