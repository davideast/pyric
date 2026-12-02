/** The Firebase Crashlytics local telemetry broker tool. */
import type { ToolRecord } from '../method-types.js';

export default {
  order: 48,
  intro:
    'Local Crashlytics telemetry (256-entry ring caps per app, zero egress): list apps, inspect reports/logs, and clear state.',
} satisfies ToolRecord;
