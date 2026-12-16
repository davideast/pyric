/**
 * Parses `pyric-live` host-mode flags owned by `@pyric/live` (`--help`/`-h`,
 * `--allow-remote-live`, `--deployed-rules`, `--telemetry`, and `--pass-through`)
 * before passing the remaining flags through to `runLiveHost`.
 */
import { passThroughOption, telemetryOption, type LiveTelemetryMode } from './refusal.js';

export const LIVE_HOST_ENTRY = 'pyric-live';

const PASS_THROUGH_FLAG = '--pass-through';
const PASS_THROUGH_PREFIX = '--pass-through=';
const TELEMETRY_FLAG = '--telemetry';
const TELEMETRY_PREFIX = '--telemetry=';
const ALLOW_REMOTE_LIVE_FLAG = '--allow-remote-live';
const DEPLOYED_RULES_FLAG = '--deployed-rules';
const DEPLOYED_RULES_PREFIX = '--deployed-rules=';

const MISSING_PASS_THROUGH_MESSAGE =
  `${LIVE_HOST_ENTRY}: --pass-through needs a Firebase import, such as --pass-through firebase/functions.`;

const MISSING_TELEMETRY_MESSAGE =
  `${LIVE_HOST_ENTRY}: --telemetry needs 'noop', 'capture', or 'refuse'.`;

const EMPTY_PASS_THROUGH_ENTRY_MESSAGE =
  `${LIVE_HOST_ENTRY}: --pass-through contains an empty entry; pass comma-separated Firebase imports such as --pass-through firebase/functions,firebase/remote-config.`;

const DEPLOYED_RULES_VALUE_MESSAGE =
  `${LIVE_HOST_ENTRY}: --deployed-rules takes no value; pass --deployed-rules to opt in.`;

type ParsedLiveHostArgs =
  | { readonly kind: 'help' }
  | { readonly kind: 'error'; readonly message: string }
  | {
      readonly kind: 'start';
      readonly allowRemotePeers: boolean;
      readonly deployedRules: boolean;
      readonly telemetry: LiveTelemetryMode;
      readonly passThrough: readonly string[];
      readonly hostArgv: readonly string[];
    };

type SplitPassThroughResult =
  | { readonly ok: true; readonly items: readonly string[] }
  | { readonly ok: false; readonly message: string };

function splitPassThroughValue(raw: string): SplitPassThroughResult {
  if (raw.trim().length === 0) {
    return { ok: false, message: MISSING_PASS_THROUGH_MESSAGE };
  }
  const parts = raw.split(',');
  const items: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.length === 0) {
      return { ok: false, message: EMPTY_PASS_THROUGH_ENTRY_MESSAGE };
    }
    items.push(trimmed);
  }
  return { ok: true, items };
}

/**
 * Splits `pyric-live` host arguments into validated `passThrough` entries,
 * `--allow-remote-live`, and the remaining flags forwarded to `runLiveHost`.
 */
export function parseLiveHostArgs(argv: readonly string[]): ParsedLiveHostArgs {
  let allowRemotePeers = false;
  let deployedRules = false;
  let rawTelemetry: string | undefined;
  const hostArgv: string[] = [];
  const rawPassThrough: string[] = [];
  let firstError: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--') {
      hostArgv.push(...argv.slice(i));
      break;
    }
    if (arg === '--help' || arg === '-h') {
      return { kind: 'help' };
    }
    if (arg === ALLOW_REMOTE_LIVE_FLAG) {
      allowRemotePeers = true;
      continue;
    }
    if (arg === DEPLOYED_RULES_FLAG) {
      deployedRules = true;
      continue;
    }
    if (arg.startsWith(DEPLOYED_RULES_PREFIX)) {
      if (firstError === null) firstError = DEPLOYED_RULES_VALUE_MESSAGE;
      continue;
    }
    if (arg === TELEMETRY_FLAG) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        if (firstError === null) firstError = MISSING_TELEMETRY_MESSAGE;
        continue;
      }
      i += 1;
      rawTelemetry = next.trim();
      if (rawTelemetry.length === 0 && firstError === null) {
        firstError = MISSING_TELEMETRY_MESSAGE;
      }
      continue;
    }
    if (arg.startsWith(TELEMETRY_PREFIX)) {
      rawTelemetry = arg.slice(TELEMETRY_PREFIX.length).trim();
      if (rawTelemetry.length === 0 && firstError === null) {
        firstError = MISSING_TELEMETRY_MESSAGE;
      }
      continue;
    }
    if (arg === PASS_THROUGH_FLAG) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        if (firstError === null) firstError = MISSING_PASS_THROUGH_MESSAGE;
        continue;
      }
      i += 1;
      const split = splitPassThroughValue(next);
      if (!split.ok) {
        if (firstError === null) firstError = split.message;
        continue;
      }
      rawPassThrough.push(...split.items);
      continue;
    }
    if (arg.startsWith(PASS_THROUGH_PREFIX)) {
      const raw = arg.slice(PASS_THROUGH_PREFIX.length);
      const split = splitPassThroughValue(raw);
      if (!split.ok) {
        if (firstError === null) firstError = split.message;
        continue;
      }
      rawPassThrough.push(...split.items);
      continue;
    }
    hostArgv.push(arg);
  }

  if (firstError !== null) {
    return { kind: 'error', message: firstError };
  }

  let telemetry: LiveTelemetryMode;
  let passThrough: readonly string[];
  try {
    telemetry = telemetryOption(LIVE_HOST_ENTRY, rawTelemetry);
    passThrough = passThroughOption(LIVE_HOST_ENTRY, rawPassThrough);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return { kind: 'error', message };
  }

  return {
    kind: 'start',
    allowRemotePeers,
    deployedRules,
    telemetry,
    passThrough,
    hostArgv,
  };
}
