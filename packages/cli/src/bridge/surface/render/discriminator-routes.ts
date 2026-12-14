/**
 * The sixteen intent tools, and the routes for the auth, app session, data,
 * storage, messaging, and rules families.
 *
 * A discriminator value with no canonical counterpart has no route and
 * resolves to no operation. The sandbox-state and branch families have their
 * own files; what a route is, and the readings every route makes of a call's
 * arguments, is `discriminator-route-shapes.ts`. This module assembles the
 * whole set in tool order.
 */
import { APP_SESSION_ROUTES } from './discriminator-app-session-routes.js';
import { ASSURANCE_ROUTES } from './discriminator-assurance-routes.js';
import { BRANCH_ROUTES } from './discriminator-branch-routes.js';
import {
  DATA_ROUTES,
  FIRESTORE_STRUCTURE_ROUTES,
  STORAGE_ROUTES,
} from './discriminator-data-routes.js';
import { SANDBOX_STATE_ROUTES } from './discriminator-sandbox-state-routes.js';
import { APP_CHECK_ROUTES, CRASHLYTICS_ROUTES } from './discriminator-telemetry-routes.js';
import type { Args, DiscriminatorRoute, DiscriminatorTool } from './discriminator-route-shapes.js';
import {
  assign,
  on,
  onBoth,
  parseJsonArray,
  parseJsonObject,
  parseJsonValue,
  text,
} from './discriminator-route-shapes.js';
import {
  controlSandboxEnvironmentSchema,
  diagnoseRuleDenialSchema,
  dryRunExperimentSchema,
  inspectAuthFlowSchema,
  inspectFirestoreStructureSchema,
  judgeAuthorizationRiskSchema,
  manageAiLogicSchema,
  manageAppCheckSchema,
  manageAppSessionSchema,
  manageAuthUsersSchema,
  manageCrashlyticsSchema,
  manageFunctionsSchema,
  manageMessagingSchema,
  manageStorageFilesSchema,
  mutateSandboxDataSchema,
  querySandboxDataSchema,
  switchAuthIdentitySchema,
  verifySecurityRulesSchema,
} from './discriminator-schemas.js';

export const DISCRIMINATOR_TOOLS: readonly DiscriminatorTool[] = [
  {
    name: 'switch_auth_identity',
    description:
      'Switch active authentication identity lens (impersonate user with tenant/claims, admin bypass, anonymous, or reset to app session).',
    parameters: switchAuthIdentitySchema,
  },
  {
    name: 'manage_auth_users',
    description:
      'Create, read, update, delete, import users, set custom claims, or mint custom tokens in the sandbox Auth pool.',
    parameters: manageAuthUsersSchema,
  },
  {
    name: 'manage_app_session',
    description:
      "Sign the application's own session in with an email and password, anonymously, with a custom token, or with a federated credential, or sign it out. The caller's own identity is unchanged.",
    parameters: manageAppSessionSchema,
  },
  {
    name: 'inspect_auth_flow',
    description:
      'Inspect active auth sessions, retrieve outbound verification/reset emails (takeMail), inspect action codes, or stage OAuth mock results.',
    parameters: inspectAuthFlowSchema,
  },
  {
    name: 'mutate_sandbox_data',
    description:
      'Perform atomic writes (set, add, update, delete, batch, transaction) across Firestore or Realtime Database.',
    parameters: mutateSandboxDataSchema,
  },
  {
    name: 'query_sandbox_data',
    description:
      'Query Firestore documents/collections or Realtime Database paths with filter constraints, sorting, and limits.',
    parameters: querySandboxDataSchema,
  },
  {
    name: 'manage_storage_files',
    description:
      'Upload (base64), download (data: URI), delete, or list files in sandbox Cloud Storage.',
    parameters: manageStorageFilesSchema,
  },
  {
    name: 'manage_messaging',
    description:
      'Send a Firebase Cloud Messaging message as the FCM server would, manage topic subscriptions, or read back the registered tokens and past deliveries.',
    parameters: manageMessagingSchema,
  },
  {
    name: 'inspect_firestore_structure',
    description:
      'Count or aggregate a Firestore query on the server, list the paths a sandbox holds, find a collection group, or find the composite indexes a set of queries need.',
    parameters: inspectFirestoreStructureSchema,
  },
  {
    name: 'diagnose_rule_denial',
    description:
      'Trace Security Rules AST expression evaluation step-by-step to diagnose permission denials.',
    parameters: diagnoseRuleDenialSchema,
  },
  {
    name: 'verify_security_rules',
    description:
      "Lint security rules, resolve '2+modules' imports, run assertion test suites, or check Pyric conformance.",
    parameters: verifySecurityRulesSchema,
  },
  {
    name: 'judge_authorization_risk',
    description:
      'Replay a captured session against candidate rules, decide its cases locally or on the hosted Rules Test API, and drive an authorization campaign from attach through export.',
    parameters: judgeAuthorizationRiskSchema,
  },
  {
    name: 'dry_run_experiment',
    description:
      'Fork an isolated sandbox branch, apply candidate rules/data, diff state/regressions against recorded traffic, and promote or discard.',
    parameters: dryRunExperimentSchema,
  },
  {
    name: 'control_sandbox_environment',
    description:
      'Control sandbox environment state: reset one or all services, pin or advance or reset the clock, simulate online/offline network connectivity, checkpoint and restore, page the event log, list attached listeners, read activity incidents, or export and load a fixture.',
    parameters: controlSandboxEnvironmentSchema,
  },
  {
    name: 'manage_functions',
    description:
      'Discover the RTDB trigger handlers a project defines, run one on a synthetic event without writing to the database, or read back the runs that fired.',
    parameters: manageFunctionsSchema,
  },
  {
    name: 'manage_ai_logic',
    description:
      "Register a scripted response on AI Logic's local answer engine, clear or list what is queued, or read the resolved engine's mode, model, upstream, and whether a key is configured. Never sends a prompt anywhere, and never returns the key itself.",
    parameters: manageAiLogicSchema,
  },
  {
    name: 'manage_crashlytics',
    description:
      'List and search apps with local Crashlytics telemetry, page/filter recorded reports, unsent queues, and logs, export versioned JSON payloads, configure bounded retention caps (up to 2048), toggle collectionEnabled, manage unsent reports, or clear buffers (zero egress).',
    parameters: manageCrashlyticsSchema,
  },
  {
    name: 'manage_app_check',
    description:
      'Inspect metadata-only local App Check token counts, minted records (256-entry cap, no raw JWTs), and consumed limited-use token IDs, or clear consumed IDs.',
    parameters: manageAppCheckSchema,
  },
];

/** The identity fields of the tools that carry a per-call auth override. */
function overrideIdentity(args: Args): Args | undefined {
  const override = args.auth;
  if (override === null || typeof override !== 'object' || Array.isArray(override)) return undefined;
  return override as Args;
}

/** The uid a rules tool evaluates as, read from its auth override. */
function overrideUid(args: Args): string | undefined {
  const override = overrideIdentity(args);
  if (override === undefined) return undefined;
  if (typeof override.tenant === 'string' || typeof override.claimsJson === 'string') {
    return undefined;
  }
  return typeof override.uid === 'string' ? override.uid : undefined;
}

const AUTH_ROUTES: DiscriminatorRoute[] = [
  {
    // The `inspect_auth_flow` tool's schema already names `whoami` among its
    // actions, so this is where the discriminator variant expresses "report
    // the held identity" without a new tool.
    tool: 'inspect_auth_flow',
    action: 'whoami',
    selects: on('action', 'whoami'),
    operation: 'get_auth_identity',
    translate: () => ({}),
  },
  {
    tool: 'inspect_auth_flow',
    action: 'list_sessions',
    selects: on('action', 'list_sessions'),
    operation: 'list_auth_sessions',
    translate: () => ({}),
  },
  {
    tool: 'inspect_auth_flow',
    action: 'take_mail',
    selects: on('action', 'take_mail'),
    operation: 'take_auth_mail',
    translate: (args) => {
      const translated: Args = {};
      assign(translated, 'email', text(args, 'email'));
      return translated;
    },
  },
  {
    tool: 'switch_auth_identity',
    action: null,
    selects: () => true,
    operation: 'switch_auth_identity',
    translate: (args) => {
      const translated: Args = { mode: args.mode };
      assign(translated, 'uid', text(args, 'uid'));
      assign(translated, 'tenant', text(args, 'tenant'));
      assign(translated, 'claims', parseJsonObject(text(args, 'claimsJson')));
      return translated;
    },
  },
  {
    tool: 'manage_auth_users',
    action: 'create',
    selects: on('action', 'create'),
    operation: 'create_auth_user',
    translate: (args) => {
      const translated: Args = {};
      assign(translated, 'uid', text(args, 'uid'));
      assign(translated, 'email', text(args, 'email'));
      assign(translated, 'password', text(args, 'password'));
      assign(translated, 'displayName', text(args, 'displayName'));
      assign(translated, 'claims', parseJsonObject(text(args, 'claimsJson')));
      return translated;
    },
  },
  {
    tool: 'manage_auth_users',
    action: 'get',
    selects: on('action', 'get'),
    operation: 'get_auth_user',
    translate: (args) => ({ uid: args.uid }),
  },
  // The user pool is read through the `pyric://auth/users` resource on this
  // variant, so the tool's list action has no route of its own.
  {
    tool: 'manage_auth_users',
    action: 'update',
    selects: on('action', 'update'),
    operation: 'update_auth_user',
    translate: (args) => {
      const translated: Args = { uid: args.uid };
      assign(translated, 'email', text(args, 'email'));
      assign(translated, 'password', text(args, 'password'));
      assign(translated, 'displayName', text(args, 'displayName'));
      assign(translated, 'disabled', args.disabled);
      assign(translated, 'emailVerified', args.emailVerified);
      return translated;
    },
  },
  {
    tool: 'manage_auth_users',
    action: 'delete',
    selects: on('action', 'delete'),
    operation: 'delete_auth_user',
    translate: (args) => ({ uid: args.uid }),
  },
  {
    tool: 'manage_auth_users',
    action: 'set_claims',
    selects: on('action', 'set_claims'),
    operation: 'set_auth_claims',
    translate: (args) => ({
      uid: args.uid,
      claims: parseJsonObject(text(args, 'claimsJson')) ?? {},
    }),
  },
  {
    tool: 'manage_auth_users',
    action: 'get_by_email',
    selects: on('action', 'get_by_email'),
    operation: 'get_auth_user_by_email',
    translate: (args) => ({ email: args.email }),
  },
  {
    tool: 'manage_auth_users',
    action: 'import',
    selects: on('action', 'import'),
    operation: 'import_auth_users',
    translate: (args) => ({ users: parseJsonArray(text(args, 'usersJson')) ?? [] }),
  },
  {
    tool: 'manage_auth_users',
    action: 'mint_token',
    selects: on('action', 'mint_token'),
    operation: 'create_auth_token',
    translate: (args) => {
      const translated: Args = { uid: args.uid };
      assign(translated, 'claims', parseJsonObject(text(args, 'claimsJson')));
      return translated;
    },
  },
];

const MESSAGING_ROUTES: DiscriminatorRoute[] = [
  {
    tool: 'manage_messaging',
    action: 'send',
    selects: on('action', 'send'),
    operation: 'send_messaging_message',
    translate: (args) => {
      const message: Args = {};
      assign(message, 'token', text(args, 'token'));
      assign(message, 'topic', text(args, 'topic'));
      assign(message, 'condition', text(args, 'condition'));
      assign(message, 'notification', parseJsonObject(text(args, 'notificationJson')));
      assign(message, 'data', parseJsonObject(text(args, 'dataJson')));
      return { message };
    },
  },
  {
    tool: 'manage_messaging',
    action: 'subscribe',
    selects: on('action', 'subscribe'),
    operation: 'subscribe_messaging_topic',
    translate: (args) => ({
      tokens: parseJsonArray(text(args, 'tokensJson')) ?? [],
      topic: args.topic,
    }),
  },
  {
    tool: 'manage_messaging',
    action: 'unsubscribe',
    selects: on('action', 'unsubscribe'),
    operation: 'unsubscribe_messaging_topic',
    translate: (args) => ({
      tokens: parseJsonArray(text(args, 'tokensJson')) ?? [],
      topic: args.topic,
    }),
  },
  {
    tool: 'manage_messaging',
    action: 'list_tokens',
    selects: on('action', 'list_tokens'),
    operation: 'list_messaging_tokens',
    translate: () => ({}),
  },
  {
    tool: 'manage_messaging',
    action: 'list_deliveries',
    selects: on('action', 'list_deliveries'),
    operation: 'list_messaging_deliveries',
    translate: (args) => {
      const translated: Args = {};
      assign(translated, 'since', args.since);
      return translated;
    },
  },
];

const FUNCTIONS_ROUTES: DiscriminatorRoute[] = [
  {
    tool: 'manage_functions',
    action: 'list_triggers',
    selects: on('action', 'list_triggers'),
    operation: 'list_functions_triggers',
    translate: () => ({}),
  },
  {
    tool: 'manage_functions',
    action: 'fire',
    selects: on('action', 'fire'),
    operation: 'fire_functions_trigger',
    translate: (args) => {
      const translated: Args = { trigger: args.trigger, path: args.path };
      assign(translated, 'value', parseJsonValue(text(args, 'valueJson')));
      return translated;
    },
  },
  {
    tool: 'manage_functions',
    action: 'executions',
    selects: on('action', 'executions'),
    operation: 'list_functions_executions',
    translate: (args) => {
      const translated: Args = {};
      assign(translated, 'since', args.since);
      return translated;
    },
  },
];

const AI_LOGIC_ROUTES: DiscriminatorRoute[] = [
  {
    tool: 'manage_ai_logic',
    action: 'script',
    selects: on('action', 'script'),
    operation: 'script_ai_logic',
    translate: (args) => {
      const match: Args = {};
      assign(match, 'substring', args.matchSubstring);
      assign(match, 'model', args.matchModel);
      const response: Args = {};
      assign(response, 'type', args.responseType);
      assign(response, 'payload', parseJsonValue(text(args, 'responsePayloadJson')));
      return { match, response };
    },
  },
  {
    tool: 'manage_ai_logic',
    action: 'clear_scripts',
    selects: on('action', 'clear_scripts'),
    operation: 'clear_ai_logic_scripts',
    translate: () => ({}),
  },
  {
    tool: 'manage_ai_logic',
    action: 'list_scripts',
    selects: on('action', 'list_scripts'),
    operation: 'list_ai_logic_scripts',
    translate: () => ({}),
  },
  {
    tool: 'manage_ai_logic',
    action: 'status',
    selects: on('action', 'status'),
    operation: 'get_ai_logic_status',
    translate: () => ({}),
  },
];

const RULES_ROUTES: DiscriminatorRoute[] = [
  {
    tool: 'diagnose_rule_denial',
    action: null,
    selects: on('service', 'firestore'),
    operation: 'diagnose_firestore_denial',
    translate: (args) => {
      const translated: Args = { operation: args.operation, path: args.path };
      assign(translated, 'uid', overrideUid(args));
      assign(translated, 'data', parseJsonObject(text(args, 'resourceDataJson')));
      return translated;
    },
  },
  {
    tool: 'diagnose_rule_denial',
    action: null,
    selects: on('service', 'database'),
    operation: 'diagnose_database_denial',
    translate: (args) => {
      const translated: Args = { operation: args.operation, path: args.path };
      assign(translated, 'uid', overrideUid(args));
      assign(translated, 'data', parseJsonValue(text(args, 'resourceDataJson')));
      return translated;
    },
  },
  ...(['firestore', 'database', 'storage'] as const).map((service) => ({
    tool: 'verify_security_rules',
    action: 'lint',
    selects: onBoth('service', service, 'action', 'lint'),
    operation: `lint_${service}_rules`,
    translate: (args: Args) => {
      const translated: Args = {};
      assign(translated, 'rules', text(args, 'source'));
      return translated;
    },
  })),
  ...(['firestore', 'database', 'storage'] as const).map((service) => ({
    tool: 'verify_security_rules',
    action: 'simulate_suite',
    selects: onBoth('service', service, 'action', 'simulate_suite'),
    operation: `simulate_${service}_rules`,
    translate: (args: Args) => translateFirstTestCase(args),
  })),
  ...(['firestore', 'database', 'storage'] as const).map((service) => ({
    tool: 'verify_security_rules',
    action: 'set',
    selects: onBoth('service', service, 'action', 'set'),
    operation: `set_${service}_rules`,
    translate: (args: Args) => ({ rules: text(args, 'source') ?? '' }),
  })),
];

interface RulesTestCase {
  operation: string;
  path: string;
  uid?: string;
  resourceDataJson?: string;
  queryJson?: string;
}

/** The suite's first case, which is the one the canonical simulate operations evaluate. */
function translateFirstTestCase(args: Args): Args {
  const cases = (args.testCases ?? []) as RulesTestCase[];
  const first = cases[0];
  if (first === undefined) throw new Error('simulate_suite requires at least one test case');
  const translated: Args = { operation: first.operation, path: first.path };
  assign(translated, 'uid', first.uid);
  // Database rules take any JSON value here, a scalar write or an update patch.
  // The canonical method refuses a non-object for the services that take only one.
  assign(translated, 'data', parseJsonValue(first.resourceDataJson));
  assign(translated, 'query', parseJsonObject(first.queryJson));
  assign(translated, 'rules', text(args, 'source'));
  return translated;
}

/** Every route, in tool order. */
export const DISCRIMINATOR_ROUTES: readonly DiscriminatorRoute[] = [
  ...AUTH_ROUTES,
  ...APP_SESSION_ROUTES,
  ...DATA_ROUTES,
  ...FIRESTORE_STRUCTURE_ROUTES,
  ...STORAGE_ROUTES,
  ...MESSAGING_ROUTES,
  ...RULES_ROUTES,
  ...ASSURANCE_ROUTES,
  ...BRANCH_ROUTES,
  ...SANDBOX_STATE_ROUTES,
  ...FUNCTIONS_ROUTES,
  ...AI_LOGIC_ROUTES,
  ...CRASHLYTICS_ROUTES,
  ...APP_CHECK_ROUTES,
];
