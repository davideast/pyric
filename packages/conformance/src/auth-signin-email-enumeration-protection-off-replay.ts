import {
  observeEmailEnumerationProtectionOffSignIn,
  type EmailEnumerationProtectionOffSignInContext,
} from '../probes/auth/auth-signin-email-enumeration-protection-off.ts';
import type { Behavior } from './capture/sdk-scenarios/replay-comparison.ts';

export interface AuthEmailEnumerationProtectionOffReplaySession {
  readonly context: EmailEnumerationProtectionOffSignInContext;
  getEmailEnumerationProtection(): Promise<boolean> | boolean;
  cleanup(): Promise<void>;
}

/**
 * `emailPrivacy.readinessConfirmedViaSignInMethods` records the live-capture
 * propagation check performed via `fetchSignInMethodsForEmail`, which is
 * intentionally out of scope in `pyric/auth` (`auth.email-enumeration`,
 * `upstream-deprecated`). `replayAuthSignInEmailEnumerationProtectionOff`
 * checks `enabledDuringCapture === false` directly through the plane's
 * `getEmailEnumerationProtection()` read-back before running the 10 sign-in
 * arms.
 */
export const EEP_OFF_NOT_COMPARED: Record<string, string> = {
  emailPrivacy:
    'Live-capture propagation metadata; enabledDuringCapture is verified directly via getEmailEnumerationProtection() === false, and fetchSignInMethodsForEmail is out of scope (auth.email-enumeration).',
};

export async function replayAuthSignInEmailEnumerationProtectionOff(
  session: AuthEmailEnumerationProtectionOffReplaySession,
): Promise<Behavior> {
  try {
    const enabled = await session.getEmailEnumerationProtection();
    if (enabled !== false) {
      throw new Error(
        `Expected emailEnumerationProtection to be false before replay, got ${String(enabled)}`,
      );
    }
    return await observeEmailEnumerationProtectionOffSignIn(session.context);
  } finally {
    await session.cleanup();
  }
}
