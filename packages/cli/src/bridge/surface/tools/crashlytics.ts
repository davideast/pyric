/** The Firebase Crashlytics local telemetry broker tool. */
import type { ToolRecord } from '../method-types.js';

export default {
  order: 48,
  intro:
    'Local Crashlytics telemetry (256-entry caps, zero egress): list, inspect, clear, toggle collection, and flush or drop unsent reports.',
} satisfies ToolRecord;
