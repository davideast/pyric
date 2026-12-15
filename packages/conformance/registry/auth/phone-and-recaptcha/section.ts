import { defineRowSection } from '../../section-rows.ts';

export const section = defineRowSection({
  surface: 'auth',
  order: 210,
  defaults: {
    section: 'Phone Auth & RecaptchaVerifier',
    status: 'conforms',
    automation: 'unit-backed',
    conformanceTests: [
      'packages/pyric/test/auth/sandbox-phone-recaptcha.test.ts',
      'packages/cli/test/serve/worker/auth-phone.test.ts',
    ],
  },
});

export const row = section.row;
