import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AIError, getAI, getGenerativeModel, type AI } from 'pyric/ai';
import { FirebaseError, deleteApp, getApps, initializeApp, type FirebaseApp } from 'pyric/app';
import { CustomProvider, getToken, initializeAppCheck } from 'pyric/app-check';
import { observeDeletedAppAiModelLifecycle } from '../../../conformance/probes/app/app-production-deleted-ai-model-lifecycle.ts';
import { resetAppRegistryForTests } from '../../dist/app/registry.js';
import { mintAppCheckToken } from '../../src/sandbox/internal/app-check-token.js';

interface DeletedAiStreamObservation {
  readonly threw: boolean;
  readonly isAIError: boolean;
  readonly isFirebaseError: boolean;
  readonly errorName: string | null;
  readonly code: string | null;
  readonly status: number | null;
  readonly mentionsAppDeleted: boolean;
  readonly chunksYielded: number;
  readonly finishReason: string | null;
}

interface DeletedAiObservationBehavior {
  readonly model: string;
  readonly hasGlobalIndexedDB: boolean;
  readonly postDeleteFactories: Record<string, unknown>;
  readonly equalConfigTopology: Record<string, unknown>;
  readonly retainedModelWithWarmAppCheck: {
    readonly countTokens: Record<string, unknown>;
    readonly generateContent: Record<string, unknown>;
    readonly generateContentStream: DeletedAiStreamObservation;
  };
  readonly retainedModelWithColdAppCheck: {
    readonly countTokens: Record<string, unknown>;
  };
  readonly survivingEqualConfigSiblingModel: {
    readonly countTokens: Record<string, unknown>;
    readonly generateContent: Record<string, unknown>;
    readonly generateContentStream: DeletedAiStreamObservation;
  };
}

const observationEnvelope = JSON.parse(
  readFileSync(
    resolve(
      import.meta.dirname,
      '../../../conformance/observations/app/app-production-deleted-ai-model-lifecycle.json',
    ),
    'utf8',
  ),
) as { fbSdkVersion: string; behavior: DeletedAiObservationBehavior };
const observation = observationEnvelope.behavior;

const EXPECTED_401_ERROR_FACTS = {
  threw: true,
  isAIError: true,
  isFirebaseError: true,
  errorName: 'AIError',
  code: 'fetch-error',
  status: 401,
  mentionsAppDeleted: false,
};

function expectedDeletedRetainedOutcomes(envelope: {
  fbSdkVersion: string;
  behavior: DeletedAiObservationBehavior;
}): {
  warm: DeletedAiObservationBehavior['retainedModelWithWarmAppCheck'];
  cold: DeletedAiObservationBehavior['retainedModelWithColdAppCheck'];
} {
  // @firebase/app-check@0.14.0 (firebase@13.5.0) clears App Check state on deleteApp(),
  // returning a placeholder token to AI Logic so retained models fail with HTTP 401 on an
  // App-Check-enforced project. Observation JSON may still be at the 12.19.0 baseline until
  // live recapture runs on main.
  if (envelope.fbSdkVersion.startsWith('12.')) {
    return {
      warm: {
        countTokens: {
          ...EXPECTED_401_ERROR_FACTS,
          hasTotalTokensKey: false,
          totalTokensIsPositiveInteger: false,
        },
        generateContent: {
          ...EXPECTED_401_ERROR_FACTS,
          finishReason: null,
          hasNonEmptyText: false,
        },
        generateContentStream: {
          ...EXPECTED_401_ERROR_FACTS,
          chunksYielded: 0,
          finishReason: null,
        },
      },
      cold: {
        countTokens: {
          ...EXPECTED_401_ERROR_FACTS,
          hasTotalTokensKey: false,
          totalTokensIsPositiveInteger: false,
        },
      },
    };
  }
  return {
    warm: envelope.behavior.retainedModelWithWarmAppCheck,
    cold: envelope.behavior.retainedModelWithColdAppCheck,
  };
}

function stripStreamChunkCount(
  streamOutcome: DeletedAiStreamObservation,
): Omit<DeletedAiStreamObservation, 'chunksYielded'> {
  const { chunksYielded: _chunksYielded, ...rest } = streamOutcome;
  return rest;
}

beforeEach(async () => {
  await resetAppRegistryForTests();
  await Promise.all(getApps().map((app) => deleteApp(app)));
});

afterEach(async () => {
  await Promise.all(getApps().map((app) => deleteApp(app)));
  await resetAppRegistryForTests();
});

test('replays production deleted-app getAI, getGenerativeModel, retained-model, and sibling lifecycle', async () => {
  const options = {
    apiKey: 'fake-api-key',
    projectId: 'production-deleted-ai-oracle',
    appId: '1:100000000000:web:deletedaioracle',
  };

  const actual = (await observeDeletedAppAiModelLifecycle<FirebaseApp, AI>({
    hasGlobalIndexedDB: false,
    classifier: {
      isAIError: (err) => err instanceof AIError,
      isFirebaseError: (err) => err instanceof FirebaseError,
    },
    createApp(role: string) {
      return initializeApp({ ...options }, `oracle-ai-${role}`);
    },
    async deleteApp(app) {
      await deleteApp(app);
    },
    async activateAppCheck(app, warmBeforeUse) {
      const provider = new CustomProvider({
        async getToken() {
          return await mintAppCheckToken(
            { appId: options.appId, projectId: options.projectId },
            3600,
          );
        },
      });
      const appCheck = initializeAppCheck(app, {
        provider,
        isTokenAutoRefreshEnabled: false,
      });
      if (warmBeforeUse) {
        await getToken(appCheck);
      }
    },
    getAI(app) {
      return getAI(app);
    },
    aiAppOf(ai) {
      return ai.app;
    },
    getGenerativeModel(ai) {
      return getGenerativeModel(ai, { model: observation.model });
    },
  })) as unknown as DeletedAiObservationBehavior;

  expect(actual.model).toBe(observation.model);
  expect(actual.hasGlobalIndexedDB).toBe(observation.hasGlobalIndexedDB);
  expect(actual.postDeleteFactories).toEqual(observation.postDeleteFactories);
  expect(actual.equalConfigTopology).toEqual(observation.equalConfigTopology);

  const expectedRetained = expectedDeletedRetainedOutcomes(observationEnvelope);

  expect(actual.retainedModelWithWarmAppCheck.countTokens).toEqual(
    expectedRetained.warm.countTokens,
  );
  expect(actual.retainedModelWithWarmAppCheck.generateContent).toEqual(
    expectedRetained.warm.generateContent,
  );
  expect(stripStreamChunkCount(actual.retainedModelWithWarmAppCheck.generateContentStream)).toEqual(
    stripStreamChunkCount(expectedRetained.warm.generateContentStream),
  );
  expect(actual.retainedModelWithWarmAppCheck.generateContentStream.chunksYielded).toBe(
    expectedRetained.warm.generateContentStream.chunksYielded,
  );

  expect(actual.retainedModelWithColdAppCheck).toEqual(expectedRetained.cold);

  expect(actual.survivingEqualConfigSiblingModel.countTokens).toEqual(
    observation.survivingEqualConfigSiblingModel.countTokens,
  );
  expect(actual.survivingEqualConfigSiblingModel.generateContent).toEqual(
    observation.survivingEqualConfigSiblingModel.generateContent,
  );
  expect(
    stripStreamChunkCount(actual.survivingEqualConfigSiblingModel.generateContentStream),
  ).toEqual(
    stripStreamChunkCount(observation.survivingEqualConfigSiblingModel.generateContentStream),
  );
  expect(
    actual.survivingEqualConfigSiblingModel.generateContentStream.chunksYielded,
  ).toBeGreaterThan(0);
});
