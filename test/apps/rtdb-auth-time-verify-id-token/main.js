import { initializeApp } from "firebase/app";
import {
  EmailAuthProvider,
  createUserWithEmailAndPassword,
  getAuth,
  reauthenticateWithCredential,
  signInWithEmailAndPassword,
} from "firebase/auth";
import { get, getDatabase, ref, set } from "firebase/database";

const app = initializeApp({
  apiKey: "demo",
  appId: "demo",
  projectId: "demo-auth-time",
  databaseURL: "https://demo-auth-time-default-rtdb.firebaseio.com",
});
const auth = getAuth(app);
const db = getDatabase(app);

window.signInUser = async (email, password) => {
  const credential = await createUserWithEmailAndPassword(auth, email, password).catch((error) => {
    if (error?.code !== "auth/email-already-in-use") throw error;
    return signInWithEmailAndPassword(auth, email, password);
  });
  const idToken = await credential.user.getIdToken();
  return { uid: credential.user.uid, idToken };
};

window.writeRecent = async (uid, value) => {
  try {
    await set(ref(db, `recent/${uid}`), value);
    const snap = await get(ref(db, `recent/${uid}`));
    return { ok: true, value: snap.val() };
  } catch (error) {
    return {
      ok: false,
      code: error?.code ?? null,
      message: String(error?.message ?? error),
    };
  }
};

window.forceRefreshToken = async () => {
  if (!auth.currentUser) throw new Error("expected signed-in user");
  return await auth.currentUser.getIdToken(true);
};

window.reauthUser = async (email, password) => {
  if (!auth.currentUser) throw new Error("expected signed-in user");
  await reauthenticateWithCredential(auth.currentUser, EmailAuthProvider.credential(email, password));
  return await auth.currentUser.getIdToken();
};
