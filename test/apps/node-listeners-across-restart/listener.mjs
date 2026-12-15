// `node --import @pyric/cli/register listener.mjs` holds long-lived Admin RTDB,
// client RTDB, client Firestore, and `.info/connected` presence listeners
// across a Vite dev server restart, logging one JSON line per event.
import { initializeApp as initializeAdminApp } from "firebase-admin/app";
import { getDatabase as getAdminDatabase } from "firebase-admin/database";
import { initializeApp as initializeClientApp } from "firebase/app";
import { getDatabase as getClientDatabase, onDisconnect, onValue, ref, set } from "firebase/database";
import { doc, getFirestore, onSnapshot } from "firebase/firestore";

process.on("unhandledRejection", (reason) => console.log(`unhandled rejection ${String(reason?.stack ?? reason)}`));
process.on("uncaughtException", (error) => console.log(`uncaught exception ${String(error?.stack ?? error)}`));

let seq = 0;
function emit(type, fields = {}) {
  seq += 1;
  console.log(`event ${JSON.stringify({ seq, at: Date.now(), type, ...fields })}`);
}

const adminApp = initializeAdminApp({
  projectId: "demo-app",
  databaseURL: "https://demo-app-default-rtdb.firebaseio.com",
});
const adminDb = getAdminDatabase(adminApp);

const clientApp = initializeClientApp({
  apiKey: "demo",
  appId: "demo",
  projectId: "demo-app",
  databaseURL: "https://demo-app-default-rtdb.firebaseio.com",
});
const clientDb = getClientDatabase(clientApp);
const clientFs = getFirestore(clientApp);

adminDb.ref("feed").on(
  "value",
  (snapshot) => emit("admin.rtdb", { val: snapshot.val() }),
  (error) => emit("admin.rtdb.error", { code: error?.code ?? null, message: String(error?.message ?? error) }),
);

onValue(
  ref(clientDb, "feed"),
  (snapshot) => emit("client.rtdb", { val: snapshot.val() }),
  (error) => emit("client.rtdb.error", { code: error?.code ?? null, message: String(error?.message ?? error) }),
);

onSnapshot(
  doc(clientFs, "feed/latest"),
  (snapshot) => emit("client.firestore", { exists: snapshot.exists(), data: snapshot.data() ?? null }),
  (error) => emit("client.firestore.error", { code: error?.code ?? null, message: String(error?.message ?? error) }),
);

const statusRef = ref(clientDb, "status/listener");
onValue(
  ref(clientDb, ".info/connected"),
  (snapshot) => {
    const connected = snapshot.val();
    emit("info.connected", { connected });
    if (connected === true) {
      onDisconnect(statusRef)
        .set("offline")
        .then(() => set(statusRef, "online"))
        .then(
          () => emit("presence.armed", { ok: true }),
          (error) => emit("presence.armed", { ok: false, code: error?.code ?? null, message: String(error?.message ?? error) }),
        );
    }
  },
  (error) => emit("info.connected.error", { code: error?.code ?? null, message: String(error?.message ?? error) }),
);
