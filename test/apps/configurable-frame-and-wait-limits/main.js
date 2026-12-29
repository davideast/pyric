import { initializeApp } from "firebase/app";
import { getDatabase, ref, get, set } from "firebase/database";

const MiB = 1024 * 1024;
const app = initializeApp({
  apiKey: "demo",
  appId: "demo",
  projectId: "demo-app",
  databaseURL: "https://demo-app-default-rtdb.firebaseio.com",
});
const database = getDatabase(app);

window.limitProbe = {
  async readSmall() {
    const snap = await get(ref(database, "items/small"));
    return { exists: snap.exists(), len: snap.val()?.length ?? 0 };
  },
  async tryWrite(mib) {
    try {
      await set(ref(database, "items/from-browser"), "b".repeat(mib * MiB));
      return { ok: true };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  },
};
