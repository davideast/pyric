import { initializeApp as initializeClient, deleteApp as deleteClientApp } from "firebase/app";
import { getDatabase, ref, set, get } from "firebase/database";
import { initializeApp as initializeAdmin, deleteApp as deleteAdminApp } from "firebase-admin/app";
import { getDatabase as getAdminDatabase } from "firebase-admin/database";

const MiB = 1024 * 1024;
const mode = process.argv[2] ?? "check-2";
const config = { projectId: "demo-app", databaseURL: "https://demo-app-default-rtdb.firebaseio.com" };
const clientApp = initializeClient({ apiKey: "demo", appId: "demo", ...config });
const adminApp = initializeAdmin(config);
const db = getDatabase(clientApp);
const adminDb = getAdminDatabase(adminApp);

async function capture(fn) {
  try {
    await fn();
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

try {
  if (mode === "check-2") {
    await adminDb.ref("items/small").set("a".repeat(1 * MiB));
    const readSmall = await get(ref(db, "items/small"));
    const adminOver = await capture(() => adminDb.ref("items/over").set("x".repeat(3 * MiB)));
    const clientOver = await capture(() => set(ref(db, "items/over"), "x".repeat(3 * MiB)));
    console.log(`RESULT ${JSON.stringify({ smallLen: readSmall.val()?.length ?? 0, adminOver, clientOver })}`);
  } else if (mode === "check-4") {
    await adminDb.ref("items/medium").set("m".repeat(3 * MiB));
    const readMedium = await get(ref(db, "items/medium"));
    console.log(`RESULT ${JSON.stringify({ mediumLen: readMedium.val()?.length ?? 0 })}`);
  }
} finally {
  await Promise.all([deleteClientApp(clientApp), deleteAdminApp(adminApp)]);
}
