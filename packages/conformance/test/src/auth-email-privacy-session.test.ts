import { describe, expect, test } from 'bun:test';
import type { Auth as AdminAuth } from 'firebase-admin/auth';
import {
  createAdminEmailPrivacyConfigClient,
  withEmailEnumerationProtectionDisabled,
  type EmailPrivacyConfigClient,
} from '../../src/auth-email-privacy-session.ts';
import {
  createSignalRestoreCoordinator,
  type SignalRestoreCoordinator,
} from '../../src/oracle-signal-restore.ts';

function createTrackedCoordinator(): {
  coordinator: SignalRestoreCoordinator;
  counts: { installed: number; detached: number };
} {
  const inner = createSignalRestoreCoordinator('[auth-email-privacy]', 'Auth emailPrivacyConfig');
  const counts = { installed: 0, detached: 0 };
  const coordinator: SignalRestoreCoordinator = {
    get isStopping(): boolean {
      return inner.isStopping;
    },
    trackMutation: (promise) => inner.trackMutation(promise),
    registerCleanup: (cleanup) => inner.registerCleanup(cleanup),
    runRestore: () => inner.runRestore(),
    installSignals: () => {
      counts.installed += 1;
      return () => {
        counts.detached += 1;
      };
    },
  };
  return { coordinator, counts };
}

function createFakeClock(): { now: () => number; sleep: (ms: number) => Promise<void> } {
  let currentMs = 1_000;
  return {
    now: () => currentMs,
    sleep: async (ms: number) => {
      currentMs += ms;
    },
  };
}

describe('createAdminEmailPrivacyConfigClient', () => {
  test('reads and updates only emailPrivacyConfig.enableImprovedEmailPrivacy and rejects non-boolean values', async () => {
    const updates: unknown[] = [];
    let nextResponse: Record<string, unknown> = {
      emailPrivacyConfig: { enableImprovedEmailPrivacy: true },
    };
    const fakeAdminAuth = {
      projectConfigManager: () => ({
        getProjectConfig: async () => nextResponse,
        updateProjectConfig: async (payload: unknown) => {
          updates.push(payload);
          return payload;
        },
      }),
    } as unknown as Pick<AdminAuth, 'projectConfigManager'>;

    const client = createAdminEmailPrivacyConfigClient(fakeAdminAuth);
    expect(await client.readEnableImprovedEmailPrivacy()).toBe(true);

    nextResponse = { emailPrivacyConfig: {} };
    expect(await client.readEnableImprovedEmailPrivacy()).toBeUndefined();

    nextResponse = {};
    expect(await client.readEnableImprovedEmailPrivacy()).toBeUndefined();

    await client.writeEnableImprovedEmailPrivacy(false);
    await client.writeEnableImprovedEmailPrivacy(true);
    expect(updates).toEqual([
      { emailPrivacyConfig: { enableImprovedEmailPrivacy: false } },
      { emailPrivacyConfig: { enableImprovedEmailPrivacy: true } },
    ]);

    nextResponse = { emailPrivacyConfig: { enableImprovedEmailPrivacy: 'true' } };
    await expect(client.readEnableImprovedEmailPrivacy()).rejects.toThrow(
      /Unexpected emailPrivacyConfig\.enableImprovedEmailPrivacy type: string/,
    );
  });
});

describe('withEmailEnumerationProtectionDisabled', () => {
  test('performs zero config writes when baseline is already false or proto3-omitted and confirmed off', async () => {
    for (const baseline of [false, undefined] as const) {
      const writes: boolean[] = [];
      const logs: string[] = [];
      const config: EmailPrivacyConfigClient = {
        readEnableImprovedEmailPrivacy: async () => baseline,
        writeEnableImprovedEmailPrivacy: async (enabled) => {
          writes.push(enabled);
        },
      };
      const result = await withEmailEnumerationProtectionDisabled(
        {
          projectId: 'demo-oracle',
          config,
          isServingProtectionDisabled: async () => true,
          log: (line) => logs.push(line),
        },
        async () => 'captured',
      );
      expect(result).toBe('captured');
      expect(writes).toEqual([]);
      expect(logs.some((line) => line.includes('zero config writes'))).toBe(true);
    }
  });

  test('fails closed without mutating when baseline is omitted and serving path does not confirm off', async () => {
    const writes: boolean[] = [];
    let bodyRan = false;
    const config: EmailPrivacyConfigClient = {
      readEnableImprovedEmailPrivacy: async () => undefined,
      writeEnableImprovedEmailPrivacy: async (enabled) => {
        writes.push(enabled);
      },
    };

    await expect(
      withEmailEnumerationProtectionDisabled(
        {
          projectId: 'demo-oracle',
          config,
          isServingProtectionDisabled: async () => false,
        },
        async () => {
          bodyRan = true;
          return 'should-not-run';
        },
      ),
    ).rejects.toThrow(/refusing to capture or mutate/);

    expect(writes).toEqual([]);
    expect(bodyRan).toBe(false);
  });

  test('toggles true to false, waits for two consecutive ready checks, runs probe, and restores with read-back', async () => {
    const events: string[] = [];
    const logs: string[] = [];
    const clock = createFakeClock();
    const { coordinator, counts } = createTrackedCoordinator();
    let stored: boolean | undefined = true;
    // Pre-probe: stale false, ready true, stale false (resets streak), ready true, ready true.
    // Post-restore: stale true, restored false.
    const servingQueue = [false, true, false, true, true, true, false];

    const config: EmailPrivacyConfigClient = {
      readEnableImprovedEmailPrivacy: async () => {
        events.push(`read:${String(stored)}`);
        return stored;
      },
      writeEnableImprovedEmailPrivacy: async (enabled) => {
        events.push(`write:${String(enabled)}`);
        // Model proto3 omitting default false on GET read-back.
        stored = enabled ? true : undefined;
      },
    };

    const result = await withEmailEnumerationProtectionDisabled(
      {
        projectId: 'demo-oracle',
        config,
        isServingProtectionDisabled: async () => {
          const next = servingQueue.shift() ?? false;
          events.push(`serving:${String(next)}`);
          return next;
        },
        readinessPollMs: 1_000,
        readinessTimeoutMs: 10_000,
        postReadySettleMs: 500,
        postRestoreTimeoutMs: 5_000,
        restoreRetryDelayMs: 0,
        coordinator,
        sleep: clock.sleep,
        now: clock.now,
        log: (line) => logs.push(line),
      },
      async () => {
        events.push('probe');
        return { ok: true };
      },
    );

    expect(result).toEqual({ ok: true });
    expect(stored).toBe(true);
    expect(counts).toEqual({ installed: 1, detached: 1 });
    expect(events).toEqual([
      'read:true',
      'write:false',
      'read:undefined',
      'serving:false',
      'serving:true',
      'serving:false',
      'serving:true',
      'serving:true',
      'probe',
      'write:true',
      'read:true',
      'serving:true',
      'serving:false',
    ]);
    expect(logs).toContain(
      '[auth-email-privacy] emailPrivacyConfig.enableImprovedEmailPrivacy restored and verified (true)',
    );
    expect(logs).toContain(
      '[auth-email-privacy] serving-path Email Enumeration Protection confirmed re-enabled',
    );
  });

  test('surfaces original disable error without redundant restore PATCH when baseline remained true', async () => {
    const writes: boolean[] = [];
    const { coordinator, counts } = createTrackedCoordinator();
    const config: EmailPrivacyConfigClient = {
      readEnableImprovedEmailPrivacy: async () => true,
      writeEnableImprovedEmailPrivacy: async (enabled) => {
        writes.push(enabled);
        throw new Error("Permission 'firebaseauth.configs.update' denied on resource 'projects/demo-oracle'");
      },
    };

    await expect(
      withEmailEnumerationProtectionDisabled(
        {
          projectId: 'demo-oracle',
          config,
          isServingProtectionDisabled: async () => false,
          coordinator,
          log: () => undefined,
        },
        async () => 'never',
      ),
    ).rejects.toThrow(/firebaseauth\.configs\.update/);

    expect(writes).toEqual([false]);
    expect(counts).toEqual({ installed: 1, detached: 1 });
  });

  test('restores true when disable PATCH throws after the server already applied false', async () => {
    const writes: boolean[] = [];
    let stored: boolean | undefined = true;
    const { coordinator } = createTrackedCoordinator();
    const config: EmailPrivacyConfigClient = {
      readEnableImprovedEmailPrivacy: async () => stored,
      writeEnableImprovedEmailPrivacy: async (enabled) => {
        writes.push(enabled);
        if (!enabled) {
          stored = false;
          throw new Error('socket hang up');
        }
        stored = true;
      },
    };

    await expect(
      withEmailEnumerationProtectionDisabled(
        {
          projectId: 'demo-oracle',
          config,
          isServingProtectionDisabled: async () => true,
          coordinator,
          restoreRetryDelayMs: 0,
          log: () => undefined,
        },
        async () => 'never',
      ),
    ).rejects.toThrow('socket hang up');

    expect(writes).toEqual([false, true]);
    expect(stored).toBe(true);
  });

  test('restores true when serving-path readiness times out and when read-back stays true', async () => {
    const clock = createFakeClock();
    let stored = true;
    const { coordinator } = createTrackedCoordinator();
    const config: EmailPrivacyConfigClient = {
      readEnableImprovedEmailPrivacy: async () => stored,
      writeEnableImprovedEmailPrivacy: async (enabled) => {
        stored = enabled;
      },
    };

    await expect(
      withEmailEnumerationProtectionDisabled(
        {
          projectId: 'demo-oracle',
          config,
          isServingProtectionDisabled: async () => false,
          readinessPollMs: 1_000,
          readinessTimeoutMs: 2_000,
          postReadySettleMs: 0,
          restoreRetryDelayMs: 0,
          coordinator,
          sleep: clock.sleep,
          now: clock.now,
          log: () => undefined,
        },
        async () => 'never',
      ),
    ).rejects.toThrow(/timed out after 2000ms/);
    expect(stored).toBe(true);

    const staleWrites: boolean[] = [];
    const second = createTrackedCoordinator();
    await expect(
      withEmailEnumerationProtectionDisabled(
        {
          projectId: 'demo-oracle',
          config: {
            readEnableImprovedEmailPrivacy: async () => true,
            writeEnableImprovedEmailPrivacy: async (enabled) => {
              staleWrites.push(enabled);
            },
          },
          isServingProtectionDisabled: async () => true,
          coordinator: second.coordinator,
          restoreRetryDelayMs: 0,
          log: () => undefined,
        },
        async () => 'never',
      ),
    ).rejects.toThrow(/still read back as true after PATCH to false/);
    expect(staleWrites).toEqual([false, true]);
  });

  test('retries restore up to 3 attempts across transient write failure and stale read-back', async () => {
    let stored = true;
    let restoreCalls = 0;
    const { coordinator } = createTrackedCoordinator();
    const config: EmailPrivacyConfigClient = {
      readEnableImprovedEmailPrivacy: async () => stored,
      writeEnableImprovedEmailPrivacy: async (enabled) => {
        if (!enabled) {
          stored = false;
          return;
        }
        restoreCalls += 1;
        if (restoreCalls === 1) {
          throw new Error('transient 503');
        }
        if (restoreCalls === 2) {
          // Leave stored false to trigger stale read-back retry.
          return;
        }
        stored = true;
      },
    };

    const result = await withEmailEnumerationProtectionDisabled(
      {
        projectId: 'demo-oracle',
        config,
        isServingProtectionDisabled: async () => !stored,
        postReadySettleMs: 0,
        postRestoreTimeoutMs: 0,
        restoreRetryDelayMs: 0,
        coordinator,
        log: () => undefined,
      },
      async () => 'ok',
    );

    expect(result).toBe('ok');
    expect(restoreCalls).toBe(3);
    expect(stored).toBe(true);
  });

  test('reports manual restore instruction on exhausted restore and wraps body failure in AggregateError', async () => {
    let stored = true;
    const { coordinator } = createTrackedCoordinator();
    const config: EmailPrivacyConfigClient = {
      readEnableImprovedEmailPrivacy: async () => stored,
      writeEnableImprovedEmailPrivacy: async (enabled) => {
        if (!enabled) {
          stored = false;
          return;
        }
        throw new Error('backend down');
      },
    };

    let caught: unknown;
    try {
      await withEmailEnumerationProtectionDisabled(
        {
          projectId: 'demo-oracle',
          config,
          isServingProtectionDisabled: async () => true,
          postReadySettleMs: 0,
          postRestoreTimeoutMs: 0,
          restoreRetryDelayMs: 0,
          coordinator,
          log: () => undefined,
        },
        async () => {
          throw new Error('probe boom');
        },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AggregateError);
    const agg = caught as AggregateError;
    expect(agg.errors).toHaveLength(2);
    expect(agg.message).toContain('Auth emailPrivacyConfig restore failed');
    expect(agg.message).toContain('ORACLE AUTH CONFIG RESTORE FAILED after 3 attempt(s)');
    expect(agg.message).toContain(
      'projects/demo-oracle/config?updateMask=emailPrivacyConfig.enableImprovedEmailPrivacy',
    );
    expect(agg.message).toContain('probe boom');
  });

  test('drains in-flight disable PATCH on interrupt before restoring and discards interrupted probe output', async () => {
    const events: string[] = [];
    let stored = true;
    let releaseDisable: (() => void) | undefined;
    let markDisableStarted: (() => void) | undefined;
    const disableStarted = new Promise<void>((resolve) => {
      markDisableStarted = resolve;
    });
    const { coordinator } = createTrackedCoordinator();

    const sessionPromise = withEmailEnumerationProtectionDisabled(
      {
        projectId: 'demo-oracle',
        config: {
          readEnableImprovedEmailPrivacy: async () => stored,
          writeEnableImprovedEmailPrivacy: async (enabled) => {
            if (!enabled) {
              events.push('disable:start');
              markDisableStarted?.();
              await new Promise<void>((resolve) => {
                releaseDisable = resolve;
              });
              stored = false;
              events.push('disable:end');
              return;
            }
            events.push('restore:write');
            stored = true;
          },
        },
        isServingProtectionDisabled: async () => true,
        coordinator,
        restoreRetryDelayMs: 0,
        log: () => undefined,
      },
      async () => 'never',
    );

    await disableStarted;
    const signalRestore = coordinator.runRestore();
    await Promise.resolve();
    expect(events).toEqual(['disable:start']);

    releaseDisable?.();
    await signalRestore;
    await expect(sessionPromise).rejects.toThrow(/capture interrupted while disabling/);
    expect(events).toEqual(['disable:start', 'disable:end', 'restore:write']);
    expect(stored).toBe(true);

    // Interrupt mid-probe discards result and skips post-restore polling.
    let storedSecond = true;
    let servingCalls = 0;
    const second = createTrackedCoordinator();
    await expect(
      withEmailEnumerationProtectionDisabled(
        {
          projectId: 'demo-oracle',
          config: {
            readEnableImprovedEmailPrivacy: async () => storedSecond,
            writeEnableImprovedEmailPrivacy: async (enabled) => {
              storedSecond = enabled;
            },
          },
          isServingProtectionDisabled: async () => {
            servingCalls += 1;
            return true;
          },
          postReadySettleMs: 0,
          postRestoreTimeoutMs: 5_000,
          restoreRetryDelayMs: 0,
          coordinator: second.coordinator,
          log: () => undefined,
        },
        async () => {
          await second.coordinator.runRestore();
          return 'stale-result';
        },
      ),
    ).rejects.toThrow(/discarding result after verified restore/);
    expect(storedSecond).toBe(true);
    expect(servingCalls).toBe(2);
  });

  test('rethrows latched restore failure when signal-triggered restore already failed', async () => {
    let stored = true;
    const { coordinator } = createTrackedCoordinator();
    await expect(
      withEmailEnumerationProtectionDisabled(
        {
          projectId: 'demo-oracle',
          config: {
            readEnableImprovedEmailPrivacy: async () => stored,
            writeEnableImprovedEmailPrivacy: async (enabled) => {
              if (!enabled) {
                stored = false;
                return;
              }
              throw new Error('restore refused');
            },
          },
          isServingProtectionDisabled: async () => true,
          postReadySettleMs: 0,
          restoreAttempts: 1,
          restoreRetryDelayMs: 0,
          coordinator,
          log: () => undefined,
        },
        async () => {
          await coordinator.runRestore().catch(() => undefined);
          return 'stale';
        },
      ),
    ).rejects.toThrow(/ORACLE AUTH CONFIG RESTORE FAILED/);
  });

  test('warns without failing when config restore is verified but post-restore serving-path lags', async () => {
    const clock = createFakeClock();
    const warnings: string[] = [];
    let stored = true;
    const { coordinator } = createTrackedCoordinator();
    const result = await withEmailEnumerationProtectionDisabled(
      {
        projectId: 'demo-oracle',
        config: {
          readEnableImprovedEmailPrivacy: async () => stored,
          writeEnableImprovedEmailPrivacy: async (enabled) => {
            stored = enabled;
          },
        },
        isServingProtectionDisabled: async () => true,
        readinessPollMs: 1_000,
        postReadySettleMs: 0,
        postRestoreTimeoutMs: 2_000,
        restoreRetryDelayMs: 0,
        coordinator,
        sleep: clock.sleep,
        now: clock.now,
        log: () => undefined,
        warn: (line) => warnings.push(line),
      },
      async () => 'done',
    );
    expect(result).toBe('done');
    expect(stored).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('config read-back confirmed true');
  });
});
