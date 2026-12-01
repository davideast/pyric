import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FirebaseError, deleteApp, type FirebaseApp } from 'pyric/app';
import { createAppForSandbox } from 'pyric/app/internal';
import { CustomProvider, initializeAppCheck } from 'pyric/app-check';
import { mintAppCheckToken } from 'pyric/sandbox/internal';
import { handleMessage, type PortLike } from '../../../src/serve/worker/host.js';
import type { InboundMessage, OutboundMessage } from '../../../src/serve/worker/protocol.js';
import { type FakePort, makeHostCtx, portPair } from './integration-support.js';

const OBS_PATH = join(
  import.meta.dir,
  '..',
  '..',
  '..',
  '..',
  'conformance',
  'observations',
  'ai',
  'ai-sdk-agent-platform-backend.json',
);

interface WireSummary {
  host: string;
  pathTemplate: string;
  query: string;
  hasApiKeyHeader: boolean;
  hasAppCheckHeader: boolean;
}

interface LiveErrorCallFacts {
  wire: WireSummary;
  threw: boolean;
  isAIError: boolean;
  isFirebaseError: boolean;
  code: string | null;
  httpStatus: number | null;
  messageMatchesExpectedErrorFetchingPrefix: boolean;
}

interface AgentPlatformBehavior {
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
    unauthenticatedRegionalUnary: LiveErrorCallFacts;
    unauthenticatedGlobalStream: LiveErrorCallFacts & {
      chunksYieldedBeforeRejection: number;
    };
    authenticatedUnknownModelGlobal: LiveErrorCallFacts;
    authenticatedCustomPublisherCountTokens: LiveErrorCallFacts;
    authenticatedTunedModelUnary: LiveErrorCallFacts;
  };
}

interface ProjectedError {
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

function loadObservation(): AgentPlatformBehavior {
  const parsed = JSON.parse(readFileSync(OBS_PATH, 'utf8')) as {
    behavior: AgentPlatformBehavior;
  };
  return parsed.behavior;
}

function projectObservedError(entry: LiveErrorCallFacts): ProjectedError {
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

function classifyWorkerError(
  err: unknown,
  isAIError: (value: unknown) => boolean,
): ProjectedError {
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
    isAIError: isAIError(err),
    isFirebaseError: err instanceof FirebaseError,
    code,
    httpStatus,
    messageMatchesExpectedErrorFetchingPrefix:
      expectedPrefix.length > 0 && message.startsWith(expectedPrefix),
  };
}

async function captureWorkerError(
  invoke: () => Promise<unknown>,
  isAIError: (value: unknown) => boolean,
): Promise<ProjectedError> {
  try {
    await invoke();
  } catch (err) {
    return classifyWorkerError(err, isAIError);
  }
  throw new Error('Expected worker AI call to throw');
}

let appSeq = 0;

describe('served SharedWorker oracle replay: ai-sdk-agent-platform-backend', () => {
  let restoreSharedWorker: () => void = () => {};

  beforeEach(() => {
    const previous = (globalThis as { SharedWorker?: unknown }).SharedWorker;
    restoreSharedWorker = () => {
      (globalThis as { SharedWorker?: unknown }).SharedWorker = previous;
    };
  });

  afterEach(() => {
    restoreSharedWorker();
  });

  async function setupServedAi() {
    const ctx = await makeHostCtx();
    (globalThis as { SharedWorker?: unknown }).SharedWorker = class {
      port: FakePort;
      addEventListener() {}
      constructor(_url: unknown, _opts: unknown) {
        const { a: clientPort, b: hostPort } = portPair();
        const hostPortLike: PortLike = {
          postMessage: (message: OutboundMessage) => hostPort.postMessage(message),
        };
        hostPort.onmessage = (event) => {
          void handleMessage(ctx, hostPortLike, event.data as InboundMessage);
        };
        this.port = clientPort;
      }
    };
    const servedAi = await import('../../../src/serve/entries/ai.js');
    return { ctx, servedAi };
  }

  it('replays AgentPlatformBackend constructor, keying, normalization, and error URL templates across SharedWorker entries/ai', async () => {
    const facts = loadObservation();
    const { ctx, servedAi } = await setupServedAi();
    const {
      AIError,
      AgentPlatformBackend,
      Backend,
      BackendType,
      GoogleAIBackend,
      getAI,
      getGenerativeModel,
    } = servedAi;
    const isAIError = (value: unknown): boolean => value instanceof AIError;

    const authApp = createAppForSandbox(
      ctx.sandbox,
      {
        apiKey: 'demo-key',
        projectId: 'sandbox',
        appId: '1:100000000000:web:workerap01',
      },
      `served-ai-ap-auth-${++appSeq}`,
    );
    const unauthApp = createAppForSandbox(
      ctx.sandbox,
      {
        apiKey: 'demo-key',
        projectId: 'sandbox',
        appId: '1:100000000000:web:workerap02',
      },
      `served-ai-ap-unauth-${++appSeq}`,
    );
    initializeAppCheck(authApp, {
      provider: new CustomProvider({
        getToken: () =>
          mintAppCheckToken(
            { appId: '1:100000000000:web:workerap01', projectId: 'sandbox' },
            3600,
          ),
      }),
      isTokenAutoRefreshEnabled: false,
    });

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
      const unauthRegionalAi = getAI(unauthApp, {
        backend: new AgentPlatformBackend('us-central1'),
      });

      let invalidBackendThrow = {
        threw: false,
        isAIError: false,
        isFirebaseError: false,
        code: null as string | null,
        name: null as string | null,
        messageIncludesInvalidBackend: false,
      };
      try {
        getAI(authApp, {
          backend: { backendType: 'VERTEX_AI' } as unknown as InstanceType<typeof Backend>,
        });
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
        handleBackendLocationGlobal: (globalDefaultAi.backend as { location: string }).location,
        handleBackendLocationRegional: (regionalAi.backend as { location: string }).location,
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

      const unauthRegionalModel = getGenerativeModel(unauthRegionalAi, {
        model: 'gemini-2.5-flash',
      });
      expect(
        await captureWorkerError(
          () => unauthRegionalModel.generateContent('Reply with one word: pong'),
          isAIError,
        ),
      ).toEqual(projectObservedError(facts.liveWireAndErrorUrls.unauthenticatedRegionalUnary));

      const unauthGlobalModel = getGenerativeModel(unauthGlobalAi, { model: 'gemini-2.5-flash' });
      let chunksYieldedBeforeRejection = 0;
      const unauthStreamErr = await captureWorkerError(async () => {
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
      }, isAIError);
      expect({
        ...unauthStreamErr,
        chunksYieldedBeforeRejection,
      }).toEqual({
        ...projectObservedError(facts.liveWireAndErrorUrls.unauthenticatedGlobalStream),
        chunksYieldedBeforeRejection:
          facts.liveWireAndErrorUrls.unauthenticatedGlobalStream.chunksYieldedBeforeRejection,
      });

      const globalUnknownModel = getGenerativeModel(globalDefaultAi, { model: 'not-a-real-model' });
      expect(
        await captureWorkerError(
          () => globalUnknownModel.generateContent('Reply with one word: pong'),
          isAIError,
        ),
      ).toEqual(projectObservedError(facts.liveWireAndErrorUrls.authenticatedUnknownModelGlobal));

      expect(
        await captureWorkerError(
          () => customPublisherModel.countTokens('Reply with one word: pong'),
          isAIError,
        ),
      ).toEqual(
        projectObservedError(facts.liveWireAndErrorUrls.authenticatedCustomPublisherCountTokens),
      );

      expect(
        await captureWorkerError(
          () => tunedModel.generateContent('Reply with one word: pong'),
          isAIError,
        ),
      ).toEqual(projectObservedError(facts.liveWireAndErrorUrls.authenticatedTunedModelUnary));

      const okReply = await shortModelOnGlobal.generateContent('Reply with one word: pong');
      expect(okReply.response.text().length).toBeGreaterThan(0);
    } finally {
      await deleteApp(authApp);
      await deleteApp(unauthApp);
      ctx.sandbox.dispose();
    }
  });
});
