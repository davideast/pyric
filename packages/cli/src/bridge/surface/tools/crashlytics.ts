/** The Firebase Crashlytics local telemetry broker tool. */
import type { ToolRecord } from '../method-types.js';

export default {
  order: 48,
  intro:
    'Local Crashlytics telemetry (bounded caps up to 2048, zero egress): list, page/search inspect, export JSON, tune retention, toggle collection, and manage unsent reports.',
} satisfies ToolRecord;
