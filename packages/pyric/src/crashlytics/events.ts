/**
 * What the Crashlytics surface puts on the sandbox event stream.
 *
 * Kept as a leaf module importing only `ServiceEventRecord` so
 * `service-event-records.ts` pulls in zero Crashlytics broker code.
 */
import type { ServiceEventRecord } from '../sandbox/types/service-event-record.js';

export const CRASHLYTICS_EVENT_RECORD = {
  service: 'crashlytics',
  operations: [
    'error_recorded',
    'log_recorded',
    'reports_flushed',
    'user_id_set',
    'custom_keys_set',
    'collection_enabled_changed',
    'unsent_reports_sent',
    'unsent_reports_deleted',
    'retention_updated',
    'app_cleared',
  ],
  target: {
    name: 'appId',
    description: 'The Firebase app identifier whose Crashlytics store changed.',
    always: true,
  },
} as const satisfies ServiceEventRecord;

/** Every operation the Crashlytics surface emits. */
export type CrashlyticsEventOperation =
  (typeof CRASHLYTICS_EVENT_RECORD)['operations'][number];
