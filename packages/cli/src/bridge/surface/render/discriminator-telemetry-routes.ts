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
    .enum([
      'list',
      'inspect',
      'clear',
      'set_collection_enabled',
      'send_unsent_reports',
      'delete_unsent_reports',
      'set_retention',
      'export',
    ])
    .describe(
      'Crashlytics inspection, paging, JSON export, retention cap, collection toggle, unsent queue, or clearing operation.',
    ),
  appId: z
    .string()
    .optional()
    .describe('Target Firebase app identifier.'),
  reportId: z
    .string()
    .optional()
    .describe("Single report identifier to export (when action is 'export')."),
  enabled: z
    .boolean()
    .nullable()
    .optional()
    .describe("Collection state (when action is 'set_collection_enabled'; null resets to enabled)."),
  fatalOnly: z
    .boolean()
    .optional()
    .describe("Return only fatal crash reports (when action is 'inspect' or 'export')."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(2048)
    .optional()
    .describe("Maximum number of entries to return per page (when action is 'list' or 'inspect')."),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Zero-based paging offset (when action is 'list' or 'inspect')."),
  cursor: z
    .string()
    .optional()
    .describe("Paging cursor ('before:<reportId>' or 'offset:<n>', for 'list' or 'inspect')."),
  bucket: z
    .enum(['all', 'reports', 'unsent', 'logs'])
    .optional()
    .describe("Bucket to page (when action is 'inspect', default 'all')."),
  query: z
    .string()
    .optional()
    .describe("Case-insensitive search filter (when action is 'list', 'inspect', or 'export')."),
  platform: z
    .enum(['web', 'android', 'ios', 'flutter'])
    .optional()
    .describe("SDK platform filter (when action is 'inspect' or 'export')."),
  includeUnsent: z
    .boolean()
    .optional()
    .describe("Include queued unsentReports (when action is 'export', default true)."),
  includeLogs: z
    .boolean()
    .optional()
    .describe("Include per-app log entries (when action is 'inspect' or 'export', default true)."),
  reportsCap: z
    .number()
    .int()
    .min(1)
    .max(2048)
    .optional()
    .describe("Bounded per-app reports/unsent ring-buffer cap (when action is 'set_retention')."),
  logsCap: z
    .number()
    .int()
    .min(1)
    .max(2048)
    .optional()
    .describe("Bounded per-app logs ring-buffer cap (when action is 'set_retention')."),
  all: z
    .boolean()
    .optional()
    .describe("Target every app explicitly (when action is 'clear' or 'export')."),
  scope: z
    .enum(['reports', 'logs', 'all'])
    .optional()
    .describe("Buffers to clear (when action is 'clear', default 'all')."),
  sourceMap: z
    .string()
    .optional()
    .describe("Source Map v3 JSON or inline data: URL (when action is 'inspect')."),
  sourceMaps: z
    .record(z.string(), z.string())
    .optional()
    .describe("Map of bundle filename/URL to Source Map v3 JSON string (when action is 'inspect')."),
  proguardMapping: z
    .string()
    .optional()
    .describe("ProGuard / R8 mapping.txt contents (when action is 'inspect')."),
  dsymMap: z
    .string()
    .optional()
    .describe("dSYM JSON or text symbol table (when action is 'inspect')."),
});

export const CRASHLYTICS_ROUTES: DiscriminatorRoute[] = [
  {
    tool: 'manage_crashlytics',
    action: 'list',
    selects: on('action', 'list'),
    operation: 'list_crashlytics_apps',
    translate: (args) => {
      const translated: Args = {};
      assign(translated, 'query', text(args, 'query'));
      assign(translated, 'limit', args.limit);
      assign(translated, 'offset', args.offset);
      assign(translated, 'cursor', text(args, 'cursor'));
      assign(translated, 'sourceMap', text(args, 'sourceMap'));
      assign(translated, 'sourceMaps', args.sourceMaps);
      assign(translated, 'proguardMapping', text(args, 'proguardMapping'));
      assign(translated, 'dsymMap', text(args, 'dsymMap'));
      return translated;
    },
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
      assign(translated, 'bucket', args.bucket);
      assign(translated, 'query', text(args, 'query'));
      assign(translated, 'platform', args.platform);
      assign(translated, 'offset', args.offset);
      assign(translated, 'cursor', text(args, 'cursor'));
      assign(translated, 'sourceMap', text(args, 'sourceMap'));
      assign(translated, 'sourceMaps', args.sourceMaps);
      assign(translated, 'proguardMapping', text(args, 'proguardMapping'));
      assign(translated, 'dsymMap', text(args, 'dsymMap'));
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
  {
    tool: 'manage_crashlytics',
    action: 'set_collection_enabled',
    selects: on('action', 'set_collection_enabled'),
    operation: 'set_crashlytics_collection_enabled',
    translate: (args) => {
      const translated: Args = {};
      assign(translated, 'appId', text(args, 'appId'));
      assign(translated, 'enabled', args.enabled);
      return translated;
    },
  },
  {
    tool: 'manage_crashlytics',
    action: 'send_unsent_reports',
    selects: on('action', 'send_unsent_reports'),
    operation: 'send_crashlytics_unsent_reports',
    translate: (args) => {
      const translated: Args = {};
      assign(translated, 'appId', text(args, 'appId'));
      return translated;
    },
  },
  {
    tool: 'manage_crashlytics',
    action: 'delete_unsent_reports',
    selects: on('action', 'delete_unsent_reports'),
    operation: 'delete_crashlytics_unsent_reports',
    translate: (args) => {
      const translated: Args = {};
      assign(translated, 'appId', text(args, 'appId'));
      return translated;
    },
  },
  {
    tool: 'manage_crashlytics',
    action: 'set_retention',
    selects: on('action', 'set_retention'),
    operation: 'set_crashlytics_retention',
    translate: (args) => {
      const translated: Args = {};
      assign(translated, 'reportsCap', args.reportsCap);
      assign(translated, 'logsCap', args.logsCap);
      return translated;
    },
  },
  {
    tool: 'manage_crashlytics',
    action: 'export',
    selects: on('action', 'export'),
    operation: 'export_crashlytics_payload',
    translate: (args) => {
      const translated: Args = {};
      assign(translated, 'appId', text(args, 'appId'));
      assign(translated, 'all', args.all);
      assign(translated, 'reportId', text(args, 'reportId'));
      assign(translated, 'fatalOnly', args.fatalOnly);
      assign(translated, 'query', text(args, 'query'));
      assign(translated, 'platform', args.platform);
      assign(translated, 'includeUnsent', args.includeUnsent);
      assign(translated, 'includeLogs', args.includeLogs);
      return translated;
    },
  },
];

export const manageAppCheckSchema = z.object({
  action: z
    .enum(['status', 'tokens', 'consumed', 'clear_consumed'])
    .describe('App Check metadata inspection or consumed-token clear action.'),
  appId: z.string().optional().describe("Filter token metadata by appId (for 'tokens')."),
  includeExpired: z
    .boolean()
    .optional()
    .describe("Include expired token records (for 'tokens', default true)."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(256)
    .optional()
    .describe("Maximum newest token metadata records (for 'tokens')."),
  tokenId: z
    .string()
    .optional()
    .describe("Single consumed token ID (jti) to clear (for 'clear_consumed')."),
  all: z
    .boolean()
    .optional()
    .describe("Explicitly clear every consumed token ID (for 'clear_consumed')."),
});

export const APP_CHECK_ROUTES: DiscriminatorRoute[] = [
  {
    tool: 'manage_app_check',
    action: 'status',
    selects: on('action', 'status'),
    operation: 'get_app_check_status',
    translate: () => ({}),
  },
  {
    tool: 'manage_app_check',
    action: 'tokens',
    selects: on('action', 'tokens'),
    operation: 'list_app_check_tokens',
    translate: (args) => {
      const translated: Args = {};
      assign(translated, 'appId', text(args, 'appId'));
      assign(translated, 'includeExpired', args.includeExpired);
      assign(translated, 'limit', args.limit);
      return translated;
    },
  },
  {
    tool: 'manage_app_check',
    action: 'consumed',
    selects: on('action', 'consumed'),
    operation: 'list_app_check_consumed',
    translate: () => ({}),
  },
  {
    tool: 'manage_app_check',
    action: 'clear_consumed',
    selects: on('action', 'clear_consumed'),
    operation: 'clear_app_check_consumed',
    translate: (args) => {
      const translated: Args = {};
      assign(translated, 'tokenId', text(args, 'tokenId'));
      assign(translated, 'all', args.all);
      return translated;
    },
  },
];
