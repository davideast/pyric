/**
 * What the App Check surface puts on the sandbox event stream.
 *
 * Kept as a leaf module importing only `ServiceEventRecord` so
 * `service-event-records.ts` pulls in zero App Check runtime code.
 */
import type { ServiceEventRecord } from '../sandbox/types/service-event-record.js';

export const APP_CHECK_EVENT_RECORD = {
  service: 'app_check',
  operations: [
    'token_minted',
    'limited_use_token_minted',
    'token_verified',
    'token_rejected',
    'token_consumed',
    'token_replay_rejected',
    'consumed_tokens_cleared',
  ],
  target: {
    name: 'appId',
    description: 'The Firebase app identifier or token jti addressed by the App Check call.',
    always: false,
  },
} as const satisfies ServiceEventRecord;

/** Every operation the App Check surface emits. */
export type AppCheckEventOperation =
  (typeof APP_CHECK_EVENT_RECORD)['operations'][number];
