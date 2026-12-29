/**
 * Bridge frame-size bounds, validation, derivation, and dynamic error messages.
 *
 * Kept free of Node and DOM runtime imports so both server and browser builds
 * share the exact same limits and close-reason formatting.
 */
import { MAX_BRIDGE_FRAME_BYTES, MAX_QUEUED_OPERATION_BYTES } from './protocol.js';

export const BYTES_PER_MIB = 1024 * 1024;
export const DEFAULT_BRIDGE_MAX_FRAME_MIB = MAX_BRIDGE_FRAME_BYTES / BYTES_PER_MIB;
export const MIN_BRIDGE_MAX_FRAME_MIB = 1;
export const MAX_BRIDGE_MAX_FRAME_MIB = 512;
export const MAX_BRIDGE_FRAME_BYTES_CAP = MAX_BRIDGE_MAX_FRAME_MIB * BYTES_PER_MIB;

/** Per-consumer pending observation byte ceiling (Ledger D7, #1385). */
export const MAX_PENDING_OBSERVATION_BYTES = 16 * BYTES_PER_MIB;

/** Single observation batch ceiling for the default frame limit. */
export const MAX_OBSERVATION_FRAME_BYTES = Math.min(
  MAX_BRIDGE_FRAME_BYTES,
  MAX_PENDING_OBSERVATION_BYTES,
);

export interface BridgeFrameLimits {
  readonly maxFrameBytes: number;
  readonly maxQueuedOperationBytes: number;
  readonly maxObservationFrameBytes: number;
  readonly hostedMethodBodyLimit: number;
}

/** Format a byte limit in MiB for user-facing error and close messages. */
export function formatByteLimitMiB(bytes: number): string {
  const mib = bytes / BYTES_PER_MIB;
  return Number.isInteger(mib) ? `${mib} MiB` : `${mib.toFixed(1)} MiB`;
}

export function isValidBridgeMaxFrameMiB(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= MIN_BRIDGE_MAX_FRAME_MIB &&
    value <= MAX_BRIDGE_MAX_FRAME_MIB
  );
}

/** Validate a configured `bridge.maxFrameMiB` value (1–512 MiB) or throw clearly. */
export function assertValidBridgeMaxFrameMiB(
  value: unknown,
  source = "'bridge.maxFrameMiB'",
): number {
  if (!isValidBridgeMaxFrameMiB(value)) {
    throw new Error(
      `pyric: invalid ${source}: expected a finite number between ${MIN_BRIDGE_MAX_FRAME_MIB} and ${MAX_BRIDGE_MAX_FRAME_MIB} (MiB).`,
    );
  }
  return value;
}

/** Convert an optional configured `maxFrameMiB` into bytes, defaulting to `MAX_BRIDGE_FRAME_BYTES`. */
export function bridgeMaxFrameBytesFromMiB(
  maxFrameMiB: number | undefined,
  source = "'bridge.maxFrameMiB'",
): number {
  if (maxFrameMiB === undefined) return MAX_BRIDGE_FRAME_BYTES;
  return Math.round(assertValidBridgeMaxFrameMiB(maxFrameMiB, source) * BYTES_PER_MIB);
}

/** Accept an optional host-advertised `maxFrameBytes` within the valid protocol ceiling. */
export function normalizeAdvertisedMaxFrameBytes(value: unknown): number | undefined {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > MAX_BRIDGE_FRAME_BYTES_CAP
  ) {
    return undefined;
  }
  return Math.floor(value);
}

/** Derive backlog, observation, and HTTP method-body ceilings from one `maxFrameBytes` knob. */
export function deriveBridgeFrameLimits(
  maxFrameBytes: number = MAX_BRIDGE_FRAME_BYTES,
): BridgeFrameLimits {
  const limit =
    typeof maxFrameBytes === 'number' && Number.isFinite(maxFrameBytes) && maxFrameBytes > 0
      ? maxFrameBytes
      : MAX_BRIDGE_FRAME_BYTES;
  return {
    maxFrameBytes: limit,
    maxQueuedOperationBytes: limit * 2,
    maxObservationFrameBytes: Math.min(limit, MAX_PENDING_OBSERVATION_BYTES),
    hostedMethodBodyLimit: limit,
  };
}

/** Also sent as an RFC 6455 WebSocket close reason; strictly <= 123 UTF-8 bytes. */
export function bridgeFrameLimitMessage(maxFrameBytes: number = MAX_BRIDGE_FRAME_BYTES): string {
  return `Bridge response exceeds ${formatByteLimitMiB(maxFrameBytes)} frame limit. Set bridge.maxFrameMiB in pyric.json or the Vite plugin.`;
}

/** Error payload for an outbound request whose encoding exceeds `maxFrameBytes`. */
export function bridgeRequestLimitError(maxFrameBytes: number = MAX_BRIDGE_FRAME_BYTES): {
  code: string;
  message: string;
} {
  return {
    code: 'resource-exhausted',
    message: `Bridge request exceeds ${formatByteLimitMiB(maxFrameBytes)} frame limit. Set bridge.maxFrameMiB in pyric.json or the Vite plugin.`,
  };
}

/** Sent as an RFC 6455 WebSocket close reason; strictly <= 123 UTF-8 bytes. */
export function bridgeBacklogCloseMessage(
  maxQueuedOperationBytes: number = MAX_QUEUED_OPERATION_BYTES,
): string {
  return `Client output backlog exceeds ${formatByteLimitMiB(maxQueuedOperationBytes)}; reconnect. Set bridge.maxFrameMiB in pyric.json or Vite.`;
}

export function bridgeQueuedOperationLimitMessage(
  maxQueuedOperationBytes: number = MAX_QUEUED_OPERATION_BYTES,
): string {
  return `This client exceeds the ${formatByteLimitMiB(maxQueuedOperationBytes)} queued operation byte limit. Set bridge.maxFrameMiB in pyric.json or the Vite plugin.`;
}

export function bridgePresenceLimitMessage(maxFrameBytes: number = MAX_BRIDGE_FRAME_BYTES): string {
  return `Consumer metadata exceeds the ${formatByteLimitMiB(maxFrameBytes)} presence frame limit. Set bridge.maxFrameMiB in pyric.json or the Vite plugin.`;
}
