import { defineRowSection } from '../../section-rows.ts';

export const section = defineRowSection({
  surface: 'auth',
  order: 216,
  defaults: {
    section: 'Phone Multi-Factor Authentication, Phone Linking & reCAPTCHA Config',
    status: 'conforms',
    automation: 'unit-backed',
    conformanceTests: [
      'packages/pyric/test/auth/sandbox-phone-mfa.test.ts',
      'packages/cli/test/serve/worker/auth-phone-mfa.test.ts',
    ],
  },
});

export const row = section.row;
