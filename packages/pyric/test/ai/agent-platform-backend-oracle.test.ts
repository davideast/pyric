/**
 * Oracle conformance replay for `ai-sdk-agent-platform-backend`:
 *   - `ai#backend-agent-platform` (AI-BACKEND-AGENT-PLATFORM)
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FirebaseError, deleteApp, type FirebaseApp } from 'pyric/app';
import { createAppForSandbox } from 'pyric/app/internal';
import { CustomProvider, initializeAppCheck } from 'pyric/app-check';
import { initializeSandbox } from 'pyric/sandbox';
import { mintAppCheckToken } from 'pyric/sandbox/internal';
import {
  AIError,
  AgentPlatformBackend,
  Backend,
  BackendType,
  GoogleAIBackend,
  getAI,
  getGenerativeModel,
} from 'pyric/ai';
import { script } from 'pyric/ai/scripting';

interface AgentPlatformWireSummary {
  host: string;
  pathTemplate: string;
  query: string;
  hasApiKeyHeader: boolean;
  hasAppCheckHeader: boolean;
}

interface AgentPlatformErrorCallFacts {
  wire: AgentPlatformWireSummary;
  threw: boolean;
  isAIError: boolean;
  isFirebaseError: boolean;
  code: string | null;
  httpStatus: number | null;
  messageMatchesExpectedErrorFetchingPrefix: boolean;
}

interface AgentPlatformObservationBehavior {
  backendConstructor: {
    defaultBackend: {
      isBackend: boolean;
      isAgentPlatformBackend: boolean;
      isGoogleAIBackend: boolean;
      backendType: string;
      matchesEnumAgentPlatform: boolean;
      location: string;
    };
    emptyLocationBackend: {
      backendType: string;
      location: string;
    };
    regionalBackend: {
      backendType: string;
      location: string;
    };
  };
  handleKeyingAndGuards: {
    carriesApp: boolean;
    handleBackendIsAgentPlatform: boolean;
    handleBackendLocationGlobal: string;
    handleBackendLocationRegional: string;
    distinctFromGoogleAiOnSameApp: boolean;
    omittedAndExplicitGlobalSameHandle: boolean;
    omittedAndEmptyLocationSameHandle: boolean;
    distinctLocationsDistinctHandlesOnSameApp: boolean;
    distinctAppsDistinctHandlesSameLocation: boolean;
    invalidBackendThrow: {
      threw: boolean;
      isAIError: boolean;
      isFirebaseError: boolean;
      code: string | null;
      name: string | null;
      messageIncludesInvalidBackend: boolean;
    };
    nonAppTargetThrew: boolean;
  };
  modelResourceNormalization: {
    shortModelOnGlobal: string;
    modelsPrefixedOnRegional: string;
    customPublisherPreserved: string;
    tunedModelPreserved: string;
  };
  liveWireAndErrorUrls: {
    unauthenticatedRegionalUnary: AgentPlatformErrorCallFacts;
    unauthenticatedGlobalStream: AgentPlatformErrorCallFacts & {
      chunksYieldedBeforeRejection: number;
    };
    authenticatedUnknownModelGlobal: AgentPlatformErrorCallFacts;
    authenticatedCustomPublisherCountTokens: AgentPlatformErrorCallFacts;
    authenticatedTunedModelUnary: AgentPlatformErrorCallFacts;
    authenticatedGlobalGenerateContent: {
      outcome: string;
      wire: AgentPlatformWireSummary;
      httpStatus: number | null;
      errorCode: string | null;
      isAIError: boolean;
      isFirebaseError: boolean;
      messageMatchesExpectedErrorFetchingPrefix: boolean;
      finishReason: string | null;
      topLevelKeySet: string[];
      helperTextIsNonEmptyString: boolean;
    };
  };
}

interface SandboxErrorProjection {
  wire: {
    host: string;
    pathTemplate: string;
    query: string;
  };
  threw: boolean;
  isAIError: boolean;
  isFirebaseError: boolean;
  code: string | null;
  httpStatus: number | null;
  messageMatchesExpectedErrorFetchingPrefix: boolean;
}

const AGENT_PLATFORM_OBS_PATH = join(
  import.meta.dir,
  '..',
  '..',
  '..',
  'conformance',
  'observations',
  'ai',
  'ai-sdk-agent-platform-backend.json',
);

function loadAgentPlatformObservation(): AgentPlatformObservationBehavior {
  const parsed = JSON.parse(readFileSync(AGENT_PLATFORM_OBS_PATH, 'utf8')) as {
    behavior: AgentPlatformObservationBehavior;
  };
  return parsed.behavior;
}

function projectObservationError(entry: AgentPlatformErrorCallFacts): SandboxErrorProjection {
  return {
    wire: {
      host: entry.wire.host,
      pathTemplate: entry.wire.pathTemplate,
      query: entry.wire.query,
    },
    threw: entry.threw,
    isAIError: entry.isAIError,
    isFirebaseError: entry.isFirebaseError,
    code: entry.code,
    httpStatus: entry.httpStatus,
    messageMatchesExpectedErrorFetchingPrefix: entry.messageMatchesExpectedErrorFetchingPrefix,
  };
}

function classifySandboxFetchError(err: unknown): SandboxErrorProjection {
  let code: string | null = null;
  let httpStatus: number | null = null;
  let message = '';
  if (err && typeof err === 'object') {
    const rec = err as {
      code?: unknown;
      message?: unknown;
      customErrorData?: { status?: unknown };
    };
    if (typeof rec.code === 'string') {
      code = rec.code;
    }
    if (typeof rec.message === 'string') {
      message = rec.message;
    }
    if (rec.customErrorData && typeof rec.customErrorData.status === 'number') {
      httpStatus = rec.customErrorData.status;
    }
  }
  const urlMatch = /^AI: Error fetching from (https:\/\/[^ ]+): \[/.exec(message);
  let host = '';
  let pathTemplate = '';
  let query = '';
  let expectedPrefix = '';
  if (urlMatch !== null && urlMatch[1] !== undefined) {
    const fullUrl = urlMatch[1];
    const parsed = new URL(fullUrl);
    host = parsed.host;
    pathTemplate = parsed.pathname.replace('/projects/sandbox/', '/projects/{project}/');
    query = parsed.search;
    if (httpStatus !== null) {
      expectedPrefix = `AI: Error fetching from ${fullUrl}: [${httpStatus}`;
    } else {
      expectedPrefix = `AI: Error fetching from ${fullUrl}: [`;
    }
  }
  return {
    wire: { host, pathTemplate, query },
    threw: true,
    isAIError: err instanceof AIError,
    isFirebaseError: err instanceof FirebaseError,
    code,
    httpStatus,
    messageMatchesExpectedErrorFetchingPrefix:
      expectedPrefix.length > 0 && message.startsWith(expectedPrefix),
  };
}

async function captureSandboxError(invoke: () => Promise<unknown>): Promise<SandboxErrorProjection> {
  try {
    await invoke();
  } catch (err) {
    return classifySandboxFetchError(err);
  }
  throw new Error('Expected sandbox AI operation to throw');
}

describe('oracle replay: ai-sdk-agent-platform-backend', () => {
  it('replays constructor defaults, handle keying, guards, and model resource normalization from captured observation', async () => {
    const facts = loadAgentPlatformObservation();
    const sandbox = initializeSandbox();
    const authApp = createAppForSandbox(
      sandbox,
      { apiKey: 'demo-key', projectId: 'sandbox', appId: '1:100000000000:web:apreplay01' },
      'ap-replay-auth',
    );
    const unauthApp = createAppForSandbox(
      sandbox,
      { apiKey: 'demo-key', projectId: 'sandbox', appId: '1:100000000000:web:apreplay02' },
      'ap-replay-unauth',
    );

    try {
      const defaultBackend = new AgentPlatformBackend();
      const emptyLocationBackend = new AgentPlatformBackend('');
      const regionalBackend = new AgentPlatformBackend('us-central1');

      expect({
        defaultBackend: {
          isBackend: defaultBackend instanceof Backend,
          isAgentPlatformBackend: defaultBackend instanceof AgentPlatformBackend,
          isGoogleAIBackend: defaultBackend instanceof GoogleAIBackend,
          backendType: defaultBackend.backendType,
          matchesEnumAgentPlatform: defaultBackend.backendType === BackendType.AGENT_PLATFORM,
          location: defaultBackend.location,
        },
        emptyLocationBackend: {
          backendType: emptyLocationBackend.backendType,
          location: emptyLocationBackend.location,
        },
        regionalBackend: {
          backendType: regionalBackend.backendType,
          location: regionalBackend.location,
        },
      }).toEqual(facts.backendConstructor);

      const googleAi = getAI(authApp, { backend: new GoogleAIBackend() });
      const globalDefaultAi = getAI(authApp, { backend: new AgentPlatformBackend() });
      const globalExplicitAi = getAI(authApp, { backend: new AgentPlatformBackend('global') });
      const globalEmptyAi = getAI(authApp, { backend: new AgentPlatformBackend('') });
      const regionalAi = getAI(authApp, { backend: new AgentPlatformBackend('us-central1') });
      const europeAi = getAI(authApp, { backend: new AgentPlatformBackend('europe-west4') });
      const asiaAi = getAI(authApp, { backend: new AgentPlatformBackend('asia-northeast1') });
      const unauthGlobalAi = getAI(unauthApp, { backend: new AgentPlatformBackend() });

      let invalidBackendThrow = {
        threw: false,
        isAIError: false,
        isFirebaseError: false,
        code: null as string | null,
        name: null as string | null,
        messageIncludesInvalidBackend: false,
      };
      try {
        getAI(authApp, { backend: { backendType: 'VERTEX_AI' } as unknown as Backend });
      } catch (err) {
        const record = err as { code?: unknown; name?: unknown; message?: unknown };
        invalidBackendThrow = {
          threw: true,
          isAIError: err instanceof AIError,
          isFirebaseError: err instanceof FirebaseError,
          code: typeof record.code === 'string' ? record.code : null,
          name: typeof record.name === 'string' ? record.name : null,
          messageIncludesInvalidBackend:
            typeof record.message === 'string' &&
            record.message.includes('Invalid backend: "VERTEX_AI"'),
        };
      }

      let nonAppTargetThrew = false;
      try {
        getAI({} as FirebaseApp);
      } catch {
        nonAppTargetThrew = true;
      }

      expect({
        carriesApp: globalDefaultAi.app === authApp,
        handleBackendIsAgentPlatform: globalDefaultAi.backend instanceof AgentPlatformBackend,
        handleBackendLocationGlobal: (globalDefaultAi.backend as AgentPlatformBackend).location,
        handleBackendLocationRegional: (regionalAi.backend as AgentPlatformBackend).location,
        distinctFromGoogleAiOnSameApp: globalDefaultAi !== googleAi,
        omittedAndExplicitGlobalSameHandle: globalDefaultAi === globalExplicitAi,
        omittedAndEmptyLocationSameHandle: globalDefaultAi === globalEmptyAi,
        distinctLocationsDistinctHandlesOnSameApp: globalDefaultAi !== regionalAi,
        distinctAppsDistinctHandlesSameLocation: globalDefaultAi !== unauthGlobalAi,
        invalidBackendThrow,
        nonAppTargetThrew,
      }).toEqual(facts.handleKeyingAndGuards);

      const shortModelOnGlobal = getGenerativeModel(globalDefaultAi, { model: 'gemini-2.5-flash' });
      const modelsPrefixedOnRegional = getGenerativeModel(regionalAi, {
        model: 'models/gemini-2.5-flash',
      });
      const customPublisherModel = getGenerativeModel(europeAi, {
        model: 'publishers/acme/models/not-a-real-model',
      });
      const tunedModel = getGenerativeModel(asiaAi, {
        model: 'tunedModels/not-a-real-tuned-model',
      });

      expect({
        shortModelOnGlobal: shortModelOnGlobal.model,
        modelsPrefixedOnRegional: modelsPrefixedOnRegional.model,
        customPublisherPreserved: customPublisherModel.model,
        tunedModelPreserved: tunedModel.model,
      }).toEqual(facts.modelResourceNormalization);
    } finally {
      await deleteApp(authApp);
      await deleteApp(unauthApp);
      sandbox.dispose();
    }
  });

  it('replays AgentPlatformBackend 401 App Check and 404 model fetch-error URL templates from captured observation', async () => {
    const facts = loadAgentPlatformObservation();
    const sandbox = initializeSandbox();
    const authApp = createAppForSandbox(
      sandbox,
      { apiKey: 'demo-key', projectId: 'sandbox', appId: '1:100000000000:web:apwire01' },
      'ap-wire-auth',
    );
    const unauthApp = createAppForSandbox(
      sandbox,
      { apiKey: 'demo-key', projectId: 'sandbox', appId: '1:100000000000:web:apwire02' },
      'ap-wire-unauth',
    );
    initializeAppCheck(authApp, {
      provider: new CustomProvider({
        getToken: () =>
          mintAppCheckToken({ appId: '1:100000000000:web:apwire01', projectId: 'sandbox' }, 3600),
      }),
      isTokenAutoRefreshEnabled: false,
    });

    try {
      const globalDefaultAi = getAI(authApp, { backend: new AgentPlatformBackend() });
      const europeAi = getAI(authApp, { backend: new AgentPlatformBackend('europe-west4') });
      const asiaAi = getAI(authApp, { backend: new AgentPlatformBackend('asia-northeast1') });
      const unauthGlobalAi = getAI(unauthApp, { backend: new AgentPlatformBackend() });
      const unauthRegionalAi = getAI(unauthApp, {
        backend: new AgentPlatformBackend('us-central1'),
      });

      const unauthRegionalModel = getGenerativeModel(unauthRegionalAi, {
        model: 'gemini-2.5-flash',
      });
      const unauthRegionalResult = await captureSandboxError(() =>
        unauthRegionalModel.generateContent('Reply with one word: pong'),
      );
      expect(unauthRegionalResult).toEqual(
        projectObservationError(facts.liveWireAndErrorUrls.unauthenticatedRegionalUnary),
      );

      const unauthGlobalModel = getGenerativeModel(unauthGlobalAi, { model: 'gemini-2.5-flash' });
      let chunksYieldedBeforeRejection = 0;
      const unauthStreamResult = await captureSandboxError(async () => {
        const streamRes = await unauthGlobalModel.generateContentStream(
          'Reply with one word: pong',
        );
        const settled = streamRes.response.then(
          () => ({ rejected: false as const, error: null as unknown }),
          (err: unknown) => ({ rejected: true as const, error: err }),
        );
        for await (const _chunk of streamRes.stream) {
          chunksYieldedBeforeRejection += 1;
        }
        const finalState = await settled;
        if (finalState.rejected) {
          throw finalState.error;
        }
      });
      expect({
        ...unauthStreamResult,
        chunksYieldedBeforeRejection,
      }).toEqual({
        ...projectObservationError(facts.liveWireAndErrorUrls.unauthenticatedGlobalStream),
        chunksYieldedBeforeRejection:
          facts.liveWireAndErrorUrls.unauthenticatedGlobalStream.chunksYieldedBeforeRejection,
      });

      const globalUnknownModel = getGenerativeModel(globalDefaultAi, { model: 'not-a-real-model' });
      const unknownModelResult = await captureSandboxError(() =>
        globalUnknownModel.generateContent('Reply with one word: pong'),
      );
      expect(unknownModelResult).toEqual(
        projectObservationError(facts.liveWireAndErrorUrls.authenticatedUnknownModelGlobal),
      );

      const customPublisherModel = getGenerativeModel(europeAi, {
        model: 'publishers/acme/models/not-a-real-model',
      });
      const customPublisherResult = await captureSandboxError(() =>
        customPublisherModel.countTokens('Reply with one word: pong'),
      );
      expect(customPublisherResult).toEqual(
        projectObservationError(facts.liveWireAndErrorUrls.authenticatedCustomPublisherCountTokens),
      );

      const tunedModel = getGenerativeModel(asiaAi, {
        model: 'tunedModels/not-a-real-tuned-model',
      });
      const tunedResult = await captureSandboxError(() =>
        tunedModel.generateContent('Reply with one word: pong'),
      );
      expect(tunedResult).toEqual(
        projectObservationError(facts.liveWireAndErrorUrls.authenticatedTunedModelUnary),
      );

      const shortModelOnGlobal = getGenerativeModel(globalDefaultAi, { model: 'gemini-2.5-flash' });
      script(globalDefaultAi, [
        { respond: { text: 'pong' } },
        {
          respond: {
            error: {
              code: 404,
              message: 'Publisher Model was not found.',
              status: 'NOT_FOUND',
            },
          },
        },
      ]);
      const sandboxOk = await shortModelOnGlobal.generateContent('Reply with one word: pong');
      expect(sandboxOk.response.text()).toBe('pong');

      const globalGenerateError = await captureSandboxError(() =>
        shortModelOnGlobal.generateContent('Reply with one word: pong'),
      );
      const liveGlobalFacts = facts.liveWireAndErrorUrls.authenticatedGlobalGenerateContent;
      expect(globalGenerateError).toEqual({
        wire: {
          host: liveGlobalFacts.wire.host,
          pathTemplate: liveGlobalFacts.wire.pathTemplate,
          query: liveGlobalFacts.wire.query,
        },
        threw: true,
        isAIError: liveGlobalFacts.isAIError,
        isFirebaseError: liveGlobalFacts.isFirebaseError,
        code: liveGlobalFacts.errorCode,
        httpStatus: liveGlobalFacts.httpStatus,
        messageMatchesExpectedErrorFetchingPrefix:
          liveGlobalFacts.messageMatchesExpectedErrorFetchingPrefix,
      });
    } finally {
      await deleteApp(authApp);
      await deleteApp(unauthApp);
      sandbox.dispose();
    }
  });
});
