import type { ApplicationVerifier } from 'pyric/auth';
import {
  setTestPhoneNumber,
  stagePhoneVerificationCode,
  startPhoneVerification,
} from 'pyric/auth/internal';
import type { OpMessage } from '../protocol.js';
import { ensureAuth, portTenant, resolveSignInTenant } from '../host-auth.js';
import { fail, ok, type HostCtx, type PortLike } from '../host-context.js';

const methods = [
  'auth.verifyPhoneNumber',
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
        const tenantId = resolveSignInTenant(ctx, port, message.tenantId);
        const verifier = makeWireApplicationVerifier(
          message.recaptchaToken,
          message.appVerificationDisabledForTesting,
        );
        const verificationId = await startPhoneVerification(
          auth,
          message.phoneNumber,
          verifier,
          tenantId,
        );
        ok(port, message.id, verificationId);
        return;
      }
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
