import { row } from './section.ts';

export default row({
  order: 20,
  featureKeys: ['getAI', 'initializeAppCheck'],
  api: 'initializeAppCheck(app) after getAI(app) in sandbox AI mode',
  behavior: '`getAI(app)` resolves App Check lazily at request time (matching `@firebase/ai@3.2.0` / `firebase@13.5.0`). Calling `initializeAppCheck` after `getAI(app)` does not throw, `getToken` works, and subsequent requests on that handle attach the token and succeed.',
  evidence: 'capture `app-check-client-get-token-before-initialize` (`initializeAfterAi`, `getTokenAfterLateInitialize`; `aiRequestAfterLateInitialize` / `aiGenerationAfterLateInitialize` pending live recapture from the prior `12.19.0` baseline after `@firebase/ai@3.2.0` switched to lazy App Check lookup).',
  oracleObservations: ['app-check-client-get-token-before-initialize'],
});
