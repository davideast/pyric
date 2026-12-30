import { FirebaseError, deleteApp, initializeApp } from "firebase/app";
import { ReCaptchaV3Provider, getToken, initializeAppCheck } from "firebase/app-check";
import { AIError, getAI, getGenerativeModel } from "firebase/ai";

const MODEL_NAME = "gemini-flash-lite-latest";

function captureSyncModelGuard(fn) {
  try {
    fn();
    return {
      threw: false,
      isAIError: false,
      isFirebaseError: false,
      code: null,
    };
  } catch (err) {
    let code = null;
    if (err && typeof err === "object" && typeof err.code === "string") {
      code = err.code;
    }
    return {
      threw: true,
      isAIError: err instanceof AIError,
      isFirebaseError: err instanceof FirebaseError,
      code,
    };
  }
}

export async function checkDeletedAppAiLifecycle(baseOptions) {
  const deletedFactoryApp = initializeApp({ ...baseOptions }, "del-ai-factory");
  const retainedAiApp = initializeApp({ ...baseOptions }, "del-ai-retained-handle");
  const retainedAiBeforeDelete = getAI(retainedAiApp);
  await deleteApp(deletedFactoryApp);
  await deleteApp(retainedAiApp);

  const deletedAppAi = getAI(deletedFactoryApp);
  const usesDeletedApp = deletedAppAi.app === deletedFactoryApp;
  const modelOnDeletedAppAi = captureSyncModelGuard(() =>
    getGenerativeModel(deletedAppAi, { model: MODEL_NAME }),
  );
  const modelOnRetainedAi = captureSyncModelGuard(() =>
    getGenerativeModel(retainedAiBeforeDelete, { model: MODEL_NAME }),
  );

  const warmOwnerApp = initializeApp({ ...baseOptions }, "del-ai-warm-owner");
  const warmAppCheck = initializeAppCheck(warmOwnerApp, {
    provider: new ReCaptchaV3Provider("6Lc-site-key-from-the-console"),
    isTokenAutoRefreshEnabled: false,
  });
  await getToken(warmAppCheck);
  const retainedWarmModel = getGenerativeModel(getAI(warmOwnerApp), { model: MODEL_NAME });

  const siblingApp = initializeApp({ ...baseOptions }, "del-ai-sibling");
  initializeAppCheck(siblingApp, {
    provider: new ReCaptchaV3Provider("6Lc-site-key-from-the-console"),
    isTokenAutoRefreshEnabled: false,
  });
  const siblingModel = getGenerativeModel(getAI(siblingApp), { model: MODEL_NAME });

  await deleteApp(warmOwnerApp);

  const captureAsyncAi401 = async (run) => {
    try {
      await run();
      return { threw: false, isAIError: false, code: null, status: null };
    } catch (err) {
      const status =
        err && typeof err === "object" && err.customErrorData && typeof err.customErrorData.status === "number"
          ? err.customErrorData.status
          : null;
      const code = err && typeof err === "object" && typeof err.code === "string" ? err.code : null;
      return { threw: true, isAIError: err instanceof AIError, code, status };
    }
  };

  const warmCountAfterDelete = await captureAsyncAi401(() =>
    retainedWarmModel.countTokens("Count after delete."),
  );
  const warmGenAfterDelete = await captureAsyncAi401(() =>
    retainedWarmModel.generateContent("Reply after delete."),
  );
  const warmStreamAfterDelete = await captureAsyncAi401(async () => {
    const streamRes = await retainedWarmModel.generateContentStream("Stream after delete.");
    for await (const _chunk of streamRes.stream) {
      // Expected to reject at HTTP 401 before yielding chunks.
    }
    await streamRes.response;
  });

  const coldOwnerApp = initializeApp({ ...baseOptions }, "del-ai-cold-owner");
  initializeAppCheck(coldOwnerApp, {
    provider: new ReCaptchaV3Provider("6Lc-site-key-from-the-console"),
    isTokenAutoRefreshEnabled: false,
  });
  const retainedColdModel = getGenerativeModel(getAI(coldOwnerApp), { model: MODEL_NAME });
  await deleteApp(coldOwnerApp);
  const coldCountAfterDelete = await captureAsyncAi401(() =>
    retainedColdModel.countTokens("Cold count after delete."),
  );

  const siblingTokens = await siblingModel.countTokens("Sibling count.");
  await deleteApp(siblingApp);

  return {
    usesDeletedApp,
    modelOnDeletedAppAi,
    modelOnRetainedAi,
    warmCountAfterDelete,
    warmGenAfterDelete,
    warmStreamAfterDelete,
    coldCountAfterDelete,
    siblingCountPositive:
      typeof siblingTokens.totalTokens === "number" && siblingTokens.totalTokens > 0,
  };
}
