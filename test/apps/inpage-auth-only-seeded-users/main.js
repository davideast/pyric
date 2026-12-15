import { initializeApp } from "firebase/app";
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword } from "firebase/auth";

const auth = getAuth(
  initializeApp({
    apiKey: "demo-fake-key",
    appId: "demo",
    projectId: "demo-auth-seeded",
  }),
);

window.authProbe = {
  runtimeMode() {
    return globalThis.__pyricRuntime?.getSnapshot?.().mode ?? null;
  },
  initialUid() {
    return new Promise((resolve) => {
      const stop = onAuthStateChanged(auth, (user) => {
        stop();
        resolve(user?.uid ?? null);
      });
    });
  },
  async signInSeeded(email, password) {
    const { user } = await signInWithEmailAndPassword(auth, email, password);
    return {
      uid: user.uid,
      email: user.email,
      displayName: user.displayName,
    };
  },
};
