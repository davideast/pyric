// `node --import @pyric/cli/register server.mjs <max-ticks>` writes ticks/<n>
// every 100 ms using both firebase-admin RTDB and the client Firestore SDK,
// while holding an Admin RTDB listener on `commands`, until `server-stop`
// appears in its working directory or `<max-ticks>` ticks are issued.
import { existsSync } from "node:fs";
import { initializeApp as initializeAdminApp } from "firebase-admin/app";
import { getDatabase as getAdminDatabase } from "firebase-admin/database";
import { initializeApp as initializeClientApp } from "firebase/app";
import { doc, getFirestore, setDoc } from "firebase/firestore";

process.on("unhandledRejection", (reason) => console.log(`unhandled rejection ${String(reason?.stack ?? reason)}`));
process.on("uncaughtException", (error) => console.log(`uncaught exception ${String(error?.stack ?? error)}`));

const maxTicks = Number(process.argv[2] ?? 1200);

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
const clientFs = getFirestore(clientApp);

adminDb.ref("commands").on(
  "value",
  (snapshot) => console.log(`command ${JSON.stringify({ at: Date.now(), val: snapshot.val() })}`),
  (error) => console.log(`command-error ${JSON.stringify({ at: Date.now(), code: error?.code ?? null, message: String(error?.message ?? error) })}`),
);

function issueWrite(sdk, n, run) {
  const issuedAt = Date.now();
  console.log(`issued ${JSON.stringify({ sdk, n, issuedAt })}`);
  return run().then(
    () => console.log(`outcome ${JSON.stringify({ sdk, n, issuedAt, settledAt: Date.now(), ok: true })}`),
    (error) => console.log(`outcome ${JSON.stringify({ sdk, n, issuedAt, settledAt: Date.now(), ok: false, code: error?.code ?? null, message: String(error?.message ?? error) })}`),
  );
}

const writes = [];
let ticks = 0;
for (let n = 0; n < maxTicks && !existsSync("server-stop"); n++) {
  ticks += 1;
  writes.push(issueWrite("admin-rtdb", n, () => adminDb.ref(`ticks/${n}`).set(n)));
  writes.push(issueWrite("client-firestore", n, () => setDoc(doc(clientFs, "ticks", String(n)), { n })));
  await new Promise((resolve) => setTimeout(resolve, 100));
}
await Promise.all(writes);
console.log(`server done ${JSON.stringify({ ticks, issued: writes.length })}`);
process.exit(0);
