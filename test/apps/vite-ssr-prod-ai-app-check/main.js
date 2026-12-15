import { initializeApp } from "firebase/app";
import { CustomProvider, getToken, initializeAppCheck } from "firebase/app-check";

const config = {
  apiKey: "AIzaSyDemoKeyForReproOnly000000000000",
  projectId: "my-real-project",
  appId: "1:123456789012:web:abcdef0123456789",
};

let appCounter = 0;

window.fetchPageAppCheckToken = async (issued) => {
  appCounter += 1;
  const app = initializeApp(config, `ssr-page-app-${appCounter}`);
  const provider = new CustomProvider({
    getToken: async () => ({ token: issued, expireTimeMillis: Date.now() + 3_600_000 }),
  });
  const appCheck = initializeAppCheck(app, { provider, isTokenAutoRefreshEnabled: false });
  const { token } = await getToken(appCheck);
  return token;
};

window.callSsrVerify = async (token, query = "") => {
  const response = await fetch(`/api/verify-app-check${query}`, {
    method: "POST",
    headers: { "x-firebase-appcheck": token },
  });
  return { status: response.status, body: await response.json() };
};
