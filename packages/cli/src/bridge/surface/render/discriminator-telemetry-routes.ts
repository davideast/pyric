/**
 * Discriminator schemas and routes for local telemetry and security inspection
 * families (Crashlytics, and later App Check), kept separate from
 * `discriminator-routes.ts` and `discriminator-schemas.ts` to keep both below
 * the 600-line ceiling.
 */
import { z } from 'zod';
import type { Args, DiscriminatorRoute } from './discriminator-route-shapes.js';
import { assign, on, text } from './discriminator-route-shapes.js';

export const manageCrashlyticsSchema = z.object({
  action: z
    .enum(['list', 'inspect', 'clear'])
    .describe('Crashlytics inspection or clearing operation.'),
  appId: z
    .string()
    .optional()
    .describe("Target Firebase app identifier (for 'inspect' or 'clear')."),
  fatalOnly: z
    .boolean()
    .optional()
    .describe("Return only fatal crash reports (when action is 'inspect')."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(256)
    .optional()
    .describe("Maximum number of newest reports/logs to return (when action is 'inspect')."),
  includeLogs: z
    .boolean()
    .optional()
    .describe("Include per-app log entries (when action is 'inspect', default true)."),
  all: z
    .boolean()
    .optional()
    .describe("Clear every app's Crashlytics state explicitly (when action is 'clear')."),
  scope: z
    .enum(['reports', 'logs', 'all'])
    .optional()
    .describe("Buffers to clear (when action is 'clear', default 'all')."),
});

export const CRASHLYTICS_ROUTES: DiscriminatorRoute[] = [
  {
    tool: 'manage_crashlytics',
    action: 'list',
    selects: on('action', 'list'),
    operation: 'list_crashlytics_apps',
    translate: () => ({}),
  },
  {
    tool: 'manage_crashlytics',
    action: 'inspect',
    selects: on('action', 'inspect'),
    operation: 'inspect_crashlytics_app',
    translate: (args) => {
      const translated: Args = {};
      assign(translated, 'appId', text(args, 'appId'));
      assign(translated, 'fatalOnly', args.fatalOnly);
      assign(translated, 'limit', args.limit);
      assign(translated, 'includeLogs', args.includeLogs);
      return translated;
    },
  },
  {
    tool: 'manage_crashlytics',
    action: 'clear',
    selects: on('action', 'clear'),
    operation: 'clear_crashlytics_app',
    translate: (args) => {
      const translated: Args = {};
      assign(translated, 'appId', text(args, 'appId'));
      assign(translated, 'all', args.all);
      assign(translated, 'scope', args.scope);
      return translated;
    },
  },
];
