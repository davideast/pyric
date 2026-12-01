import { row } from './section.ts';

const PROBE = 'packages/pyric/test/ai/agent-platform-backend-oracle.test.ts';

export default row({
  order: 55,
  featureKeys: ['AgentPlatformBackend', 'BackendType'],
  api: 'AgentPlatformBackend(location?)',
  automation: 'oracle-backed',
  behavior:
    '`new AgentPlatformBackend(location?)` constructs a `Backend` with `backendType === BackendType.AGENT_PLATFORM` and `location` defaulting to `"global"` when omitted or empty; `getAI` keys distinct handles per `(owner, location)`, rejects invalid backend types with `AIError("error")`, normalizes model resources to `publishers/google/models/<name>` while preserving custom publisher and `tunedModels/` paths, and formats sandbox error URLs under `locations/<location>/...`',
  evidence:
    'Capture `ai-sdk-agent-platform-backend` replayed across in-process (`agent-platform-backend-oracle.test.ts`, `agent-platform-backend.test.ts`), worker-host (`ai-agent-platform-backend-oracle.test.ts`, `ai-init-backends.test.ts`), and registered Node (`ai-agent-platform-backend.test.ts`) planes.',
  oracleObservations: ['ai-sdk-agent-platform-backend'],
  risk: ['specific-value', 'error-code'],
  riskScore: 4,
  riskReasons: [
    'asserts 1 specific value(s)',
    'asserts Firebase error code(s): `fetch-error`, `error`',
  ],
  conformanceTests: [
    'agent-platform-backend-oracle.test.ts',
    'agent-platform-backend.test.ts',
    'init-backends-oracle.test.ts',
    'mirror.test.ts',
  ],
  hostConformanceTests: [
    'packages/cli/test/serve/worker/ai-agent-platform-backend-oracle.test.ts',
    'packages/cli/test/serve/worker/ai-init-backends.test.ts',
    'packages/cli/test/register/ai-agent-platform-backend.test.ts',
  ],
  conformanceChecks: [
    {
      finding: 'AI-BACKEND-AGENT-PLATFORM',
      observation: 'ai-sdk-agent-platform-backend',
      expect: {
        backendConstructor: {
          defaultBackend: {
            isBackend: true,
            isAgentPlatformBackend: true,
            isGoogleAIBackend: false,
            backendType: 'AGENT_PLATFORM',
            matchesEnumAgentPlatform: true,
            location: 'global',
          },
          emptyLocationBackend: {
            backendType: 'AGENT_PLATFORM',
            location: 'global',
          },
          regionalBackend: {
            backendType: 'AGENT_PLATFORM',
            location: 'us-central1',
          },
        },
        handleKeyingAndGuards: {
          carriesApp: true,
          handleBackendIsAgentPlatform: true,
          handleBackendLocationGlobal: 'global',
          handleBackendLocationRegional: 'us-central1',
          distinctFromGoogleAiOnSameApp: true,
          omittedAndExplicitGlobalSameHandle: true,
          omittedAndEmptyLocationSameHandle: true,
          distinctLocationsDistinctHandlesOnSameApp: true,
          distinctAppsDistinctHandlesSameLocation: true,
          invalidBackendThrow: {
            threw: true,
            isAIError: true,
            isFirebaseError: true,
            code: 'error',
            name: 'FirebaseError',
            messageIncludesInvalidBackend: true,
          },
          nonAppTargetThrew: true,
        },
        modelResourceNormalization: {
          shortModelOnGlobal: 'publishers/google/models/gemini-2.5-flash',
          modelsPrefixedOnRegional: 'publishers/google/models/gemini-2.5-flash',
          customPublisherPreserved: 'publishers/acme/models/not-a-real-model',
          tunedModelPreserved: 'tunedModels/not-a-real-tuned-model',
        },
        liveWireAndErrorUrls: {
          unauthenticatedRegionalUnary: {
            wire: {
              host: 'firebasevertexai.googleapis.com',
              pathTemplate:
                '/v1beta/projects/{project}/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent',
              query: '',
              hasApiKeyHeader: true,
              hasAppCheckHeader: false,
            },
            threw: true,
            isAIError: true,
            isFirebaseError: true,
            code: 'fetch-error',
            httpStatus: 401,
            messageMatchesExpectedErrorFetchingPrefix: true,
          },
          unauthenticatedGlobalStream: {
            wire: {
              host: 'firebasevertexai.googleapis.com',
              pathTemplate:
                '/v1beta/projects/{project}/locations/global/publishers/google/models/gemini-2.5-flash:streamGenerateContent',
              query: '?alt=sse',
              hasApiKeyHeader: true,
              hasAppCheckHeader: false,
            },
            threw: true,
            isAIError: true,
            isFirebaseError: true,
            code: 'fetch-error',
            httpStatus: 401,
            messageMatchesExpectedErrorFetchingPrefix: true,
            chunksYieldedBeforeRejection: 0,
          },
          authenticatedUnknownModelGlobal: {
            wire: {
              host: 'firebasevertexai.googleapis.com',
              pathTemplate:
                '/v1beta/projects/{project}/locations/global/publishers/google/models/not-a-real-model:generateContent',
              query: '',
              hasApiKeyHeader: true,
              hasAppCheckHeader: true,
            },
            threw: true,
            isAIError: true,
            isFirebaseError: true,
            code: 'fetch-error',
            httpStatus: 404,
            messageMatchesExpectedErrorFetchingPrefix: true,
          },
          authenticatedCustomPublisherCountTokens: {
            wire: {
              host: 'firebasevertexai.googleapis.com',
              pathTemplate:
                '/v1beta/projects/{project}/locations/europe-west4/publishers/acme/models/not-a-real-model:countTokens',
              query: '',
              hasApiKeyHeader: true,
              hasAppCheckHeader: true,
            },
            threw: true,
            isAIError: true,
            isFirebaseError: true,
            code: 'fetch-error',
            httpStatus: 404,
            messageMatchesExpectedErrorFetchingPrefix: true,
          },
          authenticatedTunedModelUnary: {
            wire: {
              host: 'firebasevertexai.googleapis.com',
              pathTemplate:
                '/v1beta/projects/{project}/locations/asia-northeast1/tunedModels/not-a-real-tuned-model:generateContent',
              query: '',
              hasApiKeyHeader: true,
              hasAppCheckHeader: true,
            },
            threw: true,
            isAIError: true,
            isFirebaseError: true,
            code: 'fetch-error',
            httpStatus: 404,
            messageMatchesExpectedErrorFetchingPrefix: true,
          },
          authenticatedGlobalGenerateContent: {
            outcome: 'ai-error',
            wire: {
              host: 'firebasevertexai.googleapis.com',
              pathTemplate:
                '/v1beta/projects/{project}/locations/global/publishers/google/models/gemini-2.5-flash:generateContent',
              query: '',
              hasApiKeyHeader: true,
              hasAppCheckHeader: true,
            },
            httpStatus: 404,
            errorCode: 'fetch-error',
            isAIError: true,
            isFirebaseError: true,
            messageMatchesExpectedErrorFetchingPrefix: true,
            finishReason: null,
            topLevelKeySet: [],
            helperTextIsNonEmptyString: false,
          },
        },
      },
      probe: PROBE,
      guards:
        'AgentPlatformBackend(location?) defaults to global, keys handles per (app, location), rejects invalid backendType, normalizes model resources, and formats locations/<location>/... fetch-error URLs.',
    },
  ],
});
