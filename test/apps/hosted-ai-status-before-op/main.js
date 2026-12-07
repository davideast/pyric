import { initializeApp } from "firebase/app";
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from "firebase/app-check";
import { getAI, getGenerativeModel, GoogleAIBackend } from "firebase/ai";

const options = {
  apiKey: "AIzaSyDemoKeyForReproOnly000000000000",
  projectId: "demo-hosted-ai-init",
  appId: "1:123456789012:web:abcdef0123456789",
};

window.runGenerateContent = async () => {
  const app = initializeApp(options, "hosted-ai-init");
  self.FIREBASE_APPCHECK_DEBUG_TOKEN = true;
  initializeAppCheck(app, {
    provider: new ReCaptchaEnterpriseProvider("site-key"),
    isTokenAutoRefreshEnabled: true,
  });
  const model = getGenerativeModel(getAI(app, { backend: new GoogleAIBackend() }), {
    model: "gemini-2.5-flash",
  });
  try {
    const result = await model.generateContent("Say hi");
    return { ok: true, text: result.response.text() };
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error) };
  }
};
