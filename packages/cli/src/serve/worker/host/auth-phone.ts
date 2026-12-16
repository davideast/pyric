import { initializeRecaptchaConfig, type ApplicationVerifier } from 'pyric/auth';
import {
  createEnrollMfaSession,
  setTestPhoneNumber,
  stagePhoneVerificationCode,
  startPhoneMfaSignInVerification,
  startPhoneMfaVerification,
  startPhoneVerification,
  targetOf,
} from 'pyric/auth/internal';
import type { OpMessage } from '../protocol.js';
import { ensureAuth, portSession, portTenant, resolveSignInTenant } from '../host-auth.js';
import { fail, ok, type HostCtx, type PortLike } from '../host-context.js';
import { requireHeldUserSession } from './auth-held-sessions.js';

const methods = [
  'auth.verifyPhoneNumber',
  'auth.initializeRecaptchaConfig',
  'auth.setTestPhoneNumber',
  'auth.mockPhoneVerificationCode',
] as const;

type PhoneOp = Extract<OpMessage, { method: (typeof methods)[number] }>;
const phoneMethods: ReadonlySet<string> = new Set(methods);

export function isAuthPhoneOp(message: OpMessage): message is PhoneOp {
  return phoneMethods.has(message.method);
}

function makeWireApplicationVerifier(
  recaptchaToken: string | undefined,
  appVerificationDisabledForTesting: boolean | undefined,
): ApplicationVerifier | undefined {
  if (typeof recaptchaToken === 'string' && recaptchaToken.trim() !== '') {
    return {
      type: 'recaptcha',
      verify: async () => recaptchaToken,
    };
  }
  if (appVerificationDisabledForTesting === true) {
    return {
      type: 'recaptcha',
      verify: async () => 'test-app-verification-disabled',
    };
  }
  return undefined;
}

export async function handleAuthPhoneOp(
  ctx: HostCtx,
  port: PortLike,
  message: PhoneOp,
): Promise<void> {
  const auth = ensureAuth(ctx);
  try {
    switch (message.method) {
      case 'auth.verifyPhoneNumber': {
        const verifier = makeWireApplicationVerifier(
          message.recaptchaToken,
          message.appVerificationDisabledForTesting,
        );
        if (message.mfaEnrollSession === true) {
          const { session } = requireHeldUserSession(
            ctx,
            port,
            portSession(ctx, port),
            message as typeof message & { uid?: string; tenantId?: string | null },
            message.method,
          );
          const tenantId =
            message.tenantId === undefined ? (session.user.tenantId ?? portTenant(ctx, port)) : message.tenantId;
          const verificationId = await startPhoneMfaVerification(
            auth,
            {
              phoneNumber: message.phoneNumber ?? '',
              session: createEnrollMfaSession(session.user, targetOf(auth)),
            },
            verifier,
            tenantId,
          );
          ok(port, message.id, verificationId);
          return;
        }
        if (typeof message.mfaPendingCredential === 'string') {
          const tenantId = resolveSignInTenant(ctx, port, message.tenantId);
          const verificationId = await startPhoneMfaSignInVerification(auth, {
            mfaPendingCredential: message.mfaPendingCredential,
            enrollmentId: message.mfaEnrollmentId ?? '',
            applicationVerifier: verifier,
            explicitTenantId: tenantId,
          });
          ok(port, message.id, verificationId);
          return;
        }
        const tenantId =
          message.uid !== undefined
            ? (message.tenantId === undefined ? portTenant(ctx, port) : message.tenantId)
            : resolveSignInTenant(ctx, port, message.tenantId);
        const verificationId = await startPhoneVerification(
          auth,
          message.phoneNumber ?? '',
          verifier,
          tenantId,
        );
        ok(port, message.id, verificationId);
        return;
      }
      case 'auth.initializeRecaptchaConfig':
        await initializeRecaptchaConfig(auth);
        ok(port, message.id, null);
        return;
      case 'auth.setTestPhoneNumber':
        setTestPhoneNumber(auth, message.phoneNumber, message.verificationCode);
        ok(port, message.id, null);
        return;
      case 'auth.mockPhoneVerificationCode': {
        const tenantId =
          message.tenantId === undefined ? portTenant(ctx, port) : message.tenantId;
        stagePhoneVerificationCode(auth, message.verificationId, {
          phoneNumber: message.phoneNumber,
          code: message.code,
          expired: message.expired,
          tenantId,
        });
        ok(port, message.id, null);
        return;
      }
    }
  } catch (error) {
    fail(port, message.id, error);
  }
}
