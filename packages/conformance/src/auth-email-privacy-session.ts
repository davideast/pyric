/**
 * Scoped project-level Email Enumeration Protection session for
 * `rig: 'auth-email-privacy'` probes.
 *
 * Reads `emailPrivacyConfig.enableImprovedEmailPrivacy` before running:
 *   - When already `false` (or proto3-omitted `undefined` and confirmed off on
 *     the serving path), performs zero project-config writes.
 *   - When `undefined` and the serving path does not confirm protection is off,
 *     fails closed without mutating so an implicit baseline is never guessed.
 *   - When `true`, installs a SIGINT/SIGTERM restore guard, patches only
 *     `emailPrivacyConfig.enableImprovedEmailPrivacy` to `false` behind an
 *     in-flight mutation barrier, confirms config read-back and serving-path
 *     propagation, runs the probe, and restores `true` with up to 3 verified
 *     PATCH + GET read-back attempts.
 */
import type { Auth as AdminAuth } from 'firebase-admin/auth';
import {
  ORACLE_RESTORE_ATTEMPTS,
  createSignalRestoreCoordinator,
  type SignalRestoreCoordinator,
} from './oracle-signal-restore.ts';

const LOG_LABEL = '[auth-email-privacy]';
const RESOURCE_LABEL = 'Auth emailPrivacyConfig';
const DEFAULT_READINESS_POLL_MS = 5_000;
const DEFAULT_READINESS_TIMEOUT_MS = 120_000;
const DEFAULT_POST_READY_SETTLE_MS = 5_000;
const DEFAULT_POST_RESTORE_TIMEOUT_MS = 30_000;
const DEFAULT_RESTORE_RETRY_DELAY_MS = 1_000;

export interface EmailPrivacyConfigClient {
  readEnableImprovedEmailPrivacy(): Promise<boolean | undefined>;
  writeEnableImprovedEmailPrivacy(enabled: boolean): Promise<void>;
}

interface EmailPrivacySessionOptions {
  readonly projectId: string;
  readonly config: EmailPrivacyConfigClient;
  /** Independent serving-path check (for example fetchSignInMethodsForEmail on a known password user). */
  isServingProtectionDisabled(): Promise<boolean>;
  readonly readinessPollMs?: number;
  readonly readinessTimeoutMs?: number;
  readonly postReadySettleMs?: number;
  readonly postRestoreTimeoutMs?: number;
  readonly restoreAttempts?: number;
  readonly restoreRetryDelayMs?: number;
  readonly coordinator?: SignalRestoreCoordinator;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  readonly warn?: (line: string) => void;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

function manualRestoreInstruction(projectId: string): string {
  const encodedProject = encodeURIComponent(projectId);
  return (
    `PATCH https://identitytoolkit.googleapis.com/admin/v2/projects/${encodedProject}/config` +
    '?updateMask=emailPrivacyConfig.enableImprovedEmailPrivacy ' +
    'with {"emailPrivacyConfig":{"enableImprovedEmailPrivacy":true}} ' +
    '(or enable Email enumeration protection in Firebase Console -> Authentication -> Settings -> User actions).'
  );
}

export function createAdminEmailPrivacyConfigClient(
  adminAuth: Pick<AdminAuth, 'projectConfigManager'>,
): EmailPrivacyConfigClient {
  const manager = adminAuth.projectConfigManager();
  return {
    async readEnableImprovedEmailPrivacy(): Promise<boolean | undefined> {
      const projectConfig = await manager.getProjectConfig();
      const raw: unknown = projectConfig.emailPrivacyConfig?.enableImprovedEmailPrivacy;
      if (raw === undefined || typeof raw === 'boolean') {
        return raw;
      }
      throw new Error(
        `Unexpected emailPrivacyConfig.enableImprovedEmailPrivacy type: ${typeof raw}`,
      );
    },
    async writeEnableImprovedEmailPrivacy(enabled: boolean): Promise<void> {
      await manager.updateProjectConfig({
        emailPrivacyConfig: {
          enableImprovedEmailPrivacy: enabled,
        },
      });
    },
  };
}

async function waitForServingProtectionDisabled(options: {
  isServingProtectionDisabled: () => Promise<boolean>;
  isStopping: () => boolean;
  requiredConsecutive: number;
  pollMs: number;
  settleMs: number;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}): Promise<void> {
  const deadline = options.now() + options.timeoutMs;
  let consecutive = 0;

  for (;;) {
    if (options.isStopping()) {
      throw new Error(`${LOG_LABEL} capture interrupted while waiting for protection-off readiness.`);
    }
    const disabled = await options.isServingProtectionDisabled();
    if (disabled) {
      consecutive += 1;
      if (consecutive >= options.requiredConsecutive) {
        return;
      }
      if (options.settleMs > 0) {
        await options.sleep(options.settleMs);
      }
      continue;
    }

    consecutive = 0;
    const remaining = deadline - options.now();
    if (remaining <= 0) {
      throw new Error(
        `${LOG_LABEL} timed out after ${options.timeoutMs}ms waiting for serving-path confirmation ` +
          'that Email Enumeration Protection is disabled (fetchSignInMethodsForEmail did not report password).',
      );
    }
    const delayMs = Math.min(options.pollMs, remaining);
    if (delayMs > 0) {
      await options.sleep(delayMs);
    }
  }
}

async function restoreEmailPrivacyEnabled(options: {
  projectId: string;
  config: EmailPrivacyConfigClient;
  disableSucceeded: boolean;
  attempts: number;
  retryDelayMs: number;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}): Promise<boolean> {
  if (!options.disableSucceeded) {
    try {
      const current = await options.config.readEnableImprovedEmailPrivacy();
      if (current === true) {
        options.log(
          `${LOG_LABEL} emailPrivacyConfig.enableImprovedEmailPrivacy remained true after failed disable; no restore PATCH needed`,
        );
        return false;
      }
    } catch {
      // Fall through to explicit PATCH + read-back when state cannot be confirmed.
    }
  }

  let lastReason = 'unknown restore error';
  for (let attempt = 1; attempt <= options.attempts; attempt += 1) {
    const isLast = attempt === options.attempts;
    try {
      await options.config.writeEnableImprovedEmailPrivacy(true);
      const readBack = await options.config.readEnableImprovedEmailPrivacy();
      if (readBack === true) {
        options.log(
          `${LOG_LABEL} emailPrivacyConfig.enableImprovedEmailPrivacy restored and verified (true)`,
        );
        return true;
      }
      lastReason = `read-back after restore returned ${String(readBack)}, expected true`;
    } catch (err) {
      lastReason = errorMessage(err);
    }
    if (!isLast && options.retryDelayMs > 0) {
      await options.sleep(options.retryDelayMs);
    }
  }

  throw new Error(
    `ORACLE AUTH CONFIG RESTORE FAILED after ${options.attempts} attempt(s): ${lastReason}. ` +
      `Restore by hand: ${manualRestoreInstruction(options.projectId)}`,
  );
}

async function waitForServingProtectionRestored(options: {
  isServingProtectionDisabled: () => Promise<boolean>;
  pollMs: number;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (line: string) => void;
  warn: (line: string) => void;
}): Promise<void> {
  if (options.timeoutMs <= 0) {
    return;
  }
  const deadline = options.now() + options.timeoutMs;
  for (;;) {
    try {
      const stillDisabled = await options.isServingProtectionDisabled();
      if (!stillDisabled) {
        options.log(`${LOG_LABEL} serving-path Email Enumeration Protection confirmed re-enabled`);
        return;
      }
    } catch (err) {
      options.warn(
        `${LOG_LABEL} warning: config read-back confirmed true, but post-restore serving-path check threw: ${errorMessage(err)}`,
      );
      return;
    }
    const remaining = deadline - options.now();
    if (remaining <= 0) {
      options.warn(
        `${LOG_LABEL} warning: config read-back confirmed true, but serving-path propagation did not settle within ${options.timeoutMs}ms`,
      );
      return;
    }
    const delayMs = Math.min(options.pollMs, remaining);
    if (delayMs > 0) {
      await options.sleep(delayMs);
    }
  }
}

export async function withEmailEnumerationProtectionDisabled<T>(
  options: EmailPrivacySessionOptions,
  runProbe: () => Promise<T>,
): Promise<T> {
  const pollMs = options.readinessPollMs ?? DEFAULT_READINESS_POLL_MS;
  const timeoutMs = options.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;
  const settleMs = options.postReadySettleMs ?? DEFAULT_POST_READY_SETTLE_MS;
  const postRestoreTimeoutMs = options.postRestoreTimeoutMs ?? DEFAULT_POST_RESTORE_TIMEOUT_MS;
  const restoreAttempts = options.restoreAttempts ?? ORACLE_RESTORE_ATTEMPTS;
  const restoreRetryDelayMs = options.restoreRetryDelayMs ?? DEFAULT_RESTORE_RETRY_DELAY_MS;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? ((line: string) => console.log(line));
  const warn = options.warn ?? ((line: string) => console.warn(line));

  if (!Number.isInteger(restoreAttempts) || restoreAttempts < 1) {
    throw new Error(`restoreAttempts must be a positive integer, got ${String(restoreAttempts)}`);
  }

  const baseline = await options.config.readEnableImprovedEmailPrivacy();
  if (baseline === undefined) {
    const alreadyDisabled = await options.isServingProtectionDisabled();
    if (!alreadyDisabled) {
      throw new Error(
        `${LOG_LABEL} refusing to capture or mutate: emailPrivacyConfig.enableImprovedEmailPrivacy ` +
          'is omitted (undefined), and the serving-path readiness check did not confirm Email ' +
          'Enumeration Protection is disabled.',
      );
    }
    log(`${LOG_LABEL} Email Enumeration Protection already disabled (omitted); zero config writes`);
    return runProbe();
  }

  if (baseline === false) {
    await waitForServingProtectionDisabled({
      isServingProtectionDisabled: options.isServingProtectionDisabled,
      isStopping: () => false,
      requiredConsecutive: 1,
      pollMs,
      settleMs: 0,
      timeoutMs,
      sleep,
      now,
    });
    log(`${LOG_LABEL} Email Enumeration Protection already disabled (false); zero config writes`);
    return runProbe();
  }

  const coordinator =
    options.coordinator ?? createSignalRestoreCoordinator(LOG_LABEL, RESOURCE_LABEL);
  const detachSignals = coordinator.installSignals();

  let disableSucceeded = false;
  let didRestorePatch = false;
  let hasRestoreFailure = false;
  let latchedRestoreError: unknown;

  const ensureRestored = async (): Promise<void> => {
    await coordinator.runRestore();
    if (hasRestoreFailure) {
      throw latchedRestoreError;
    }
  };

  let result: T;
  let interruptedBeforeRestore = false;
  try {
    try {
      if (coordinator.isStopping) {
        throw new Error(`${LOG_LABEL} capture interrupted before disabling Email Enumeration Protection.`);
      }

      coordinator.registerCleanup(async () => {
        try {
          didRestorePatch = await restoreEmailPrivacyEnabled({
            projectId: options.projectId,
            config: options.config,
            disableSucceeded,
            attempts: restoreAttempts,
            retryDelayMs: restoreRetryDelayMs,
            sleep,
            log,
          });
        } catch (err) {
          hasRestoreFailure = true;
          latchedRestoreError = err;
          throw err;
        }
      });

      await coordinator.trackMutation(
        (async () => {
          await options.config.writeEnableImprovedEmailPrivacy(false);
          disableSucceeded = true;
        })(),
      );

      if (coordinator.isStopping) {
        throw new Error(`${LOG_LABEL} capture interrupted while disabling Email Enumeration Protection.`);
      }

      const afterDisable = await options.config.readEnableImprovedEmailPrivacy();
      if (afterDisable === true) {
        throw new Error(
          `${LOG_LABEL} emailPrivacyConfig.enableImprovedEmailPrivacy still read back as true after PATCH to false.`,
        );
      }

      await waitForServingProtectionDisabled({
        isServingProtectionDisabled: options.isServingProtectionDisabled,
        isStopping: () => coordinator.isStopping,
        requiredConsecutive: 2,
        pollMs,
        settleMs,
        timeoutMs,
        sleep,
        now,
      });

      if (coordinator.isStopping) {
        throw new Error(`${LOG_LABEL} capture interrupted before running probe body.`);
      }

      result = await runProbe();
      interruptedBeforeRestore = coordinator.isStopping;
    } catch (bodyError) {
      try {
        await ensureRestored();
      } catch (restoreError) {
        throw new AggregateError(
          [bodyError, restoreError],
          `${errorMessage(restoreError)} The probe run itself also failed: ${errorMessage(bodyError)}`,
        );
      }
      throw bodyError;
    }

    await ensureRestored();
  } finally {
    detachSignals();
  }

  if (interruptedBeforeRestore) {
    throw new Error(
      `${LOG_LABEL} capture interrupted during probe execution; discarding result after verified restore.`,
    );
  }

  if (didRestorePatch) {
    await waitForServingProtectionRestored({
      isServingProtectionDisabled: options.isServingProtectionDisabled,
      pollMs,
      timeoutMs: postRestoreTimeoutMs,
      sleep,
      now,
      log,
      warn,
    });
  }

  return result;
}
