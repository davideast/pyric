import { defineRowSection } from '../../section-rows.ts';

export const section = defineRowSection({
  surface: 'auth',
  order: 215,
  defaults: {
    section: 'TOTP Multi-Factor Authentication',
    status: 'conforms',
    automation: 'unit-backed',
    conformanceTests: [
      'packages/pyric/test/auth/sandbox-totp-mfa.test.ts',
      'packages/cli/test/serve/worker/auth-totp-mfa.test.ts',
    ],
  },
});

export const row = section.row;
