import { initializeApp } from "firebase/app";
import { getDatabase, ref, get } from "firebase/database";

const app = initializeApp({
  apiKey: "demo",
  appId: "demo",
  projectId: "demo-app",
  databaseURL: "https://demo-app-default-rtdb.firebaseio.com",
});
const database = getDatabase(app);

window.rtdbProbe = {
  async readLarge() {
    const snap = await get(ref(database, "items/large"));
    const val = snap.val();
    const childKeys = [];
    snap.forEach((child) => {
      childKeys.push(child.key);
    });
    return {
      exists: snap.exists(),
      size: snap.size,
      childKeys,
      partALen: val?.partA?.length ?? 0,
      partBLen: val?.partB?.length ?? 0,
      partCLen: val?.partC?.length ?? 0,
    };
  },
  async readStructured() {
    const snap = await get(ref(database, "items/structured"));
    return {
      val: snap.val(),
      exportVal: snap.exportVal(),
      nestedExportVal: snap.child("tags").exportVal(),
      prioritizedExportVal: snap.child("ranked/first").exportVal(),
    };
  },
};
