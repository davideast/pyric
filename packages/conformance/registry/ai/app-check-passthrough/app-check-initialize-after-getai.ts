import { row } from './section.ts';

export default row({
  order: 40,
  featureKeys: ['getAI', 'initializeAppCheck'],
  api: 'initializeAppCheck(app) after getAI(app)',
  behavior: 'Calling `initializeAppCheck` after `getAI(app)` built a model does not throw, `getToken` works, and subsequent requests resolve App Check lazily at request time and send `X-Firebase-AppCheck` (matching `@firebase/ai@3.2.0` / `firebase@13.5.0`).',
  evidence: 'capture `app-check-client-get-token-before-initialize` (`initializeAfterAi`, `getTokenAfterLateInitialize`; `aiRequestAfterLateInitialize` / `aiGenerationAfterLateInitialize` pending live recapture from the prior `12.19.0` baseline after `@firebase/ai@3.2.0` switched to lazy App Check lookup).',
  oracleObservations: ['app-check-client-get-token-before-initialize'],
});
