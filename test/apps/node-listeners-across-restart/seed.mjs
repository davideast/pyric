// `node seed.mjs status` prints status/listener from RTDB.
// `node seed.mjs write <n>` sets RTDB feed = <n> and Firestore feed/latest = { n: <n> }.
import { initializeApp } from "firebase-admin/app";
import { getDatabase } from "firebase-admin/database";
import { getFirestore } from "firebase-admin/firestore";

const app = initializeApp({
  projectId: "demo-app",
  databaseURL: "https://demo-app-default-rtdb.firebaseio.com",
});
const db = getDatabase(app);
const fs = getFirestore(app);

const [command, rawValue] = process.argv.slice(2);
if (command === "status") {
  const status = (await db.ref("status/listener").get()).val();
  console.log(`status ${JSON.stringify(status)}`);
} else if (command === "write") {
  const n = Number(rawValue);
  if (!Number.isFinite(n)) throw new Error(`expected numeric value, got ${rawValue}`);
  await db.ref("feed").set(n);
  await fs.doc("feed/latest").set({ n });
  console.log(`seeded ${JSON.stringify({ n })}`);
} else {
  throw new Error(`unknown command: ${String(command)}`);
}
process.exit(0);
