// `node command.mjs ping` sets RTDB commands = "ping".
// `node command.mjs read-ticks` reads stored ticks from Admin RTDB and Admin Firestore.
import { initializeApp } from "firebase-admin/app";
import { getDatabase } from "firebase-admin/database";
import { getFirestore } from "firebase-admin/firestore";

const app = initializeApp({
  projectId: "demo-app",
  databaseURL: "https://demo-app-default-rtdb.firebaseio.com",
});
const db = getDatabase(app);
const fs = getFirestore(app);

const [command] = process.argv.slice(2);
if (command === "ping") {
  await db.ref("commands").set("ping");
  console.log("command ping sent");
} else if (command === "read-ticks") {
  const rtdbSnap = await db.ref("ticks").get();
  const rtdb = [];
  rtdbSnap.forEach((child) => {
    if (child.val() === Number(child.key)) rtdb.push(Number(child.key));
  });
  rtdb.sort((a, b) => a - b);

  const fsSnap = await fs.collection("ticks").get();
  const firestore = [];
  fsSnap.forEach((docSnap) => {
    const n = docSnap.data()?.n;
    if (typeof n === "number" && String(n) === docSnap.id) firestore.push(n);
  });
  firestore.sort((a, b) => a - b);

  console.log(`ticks ${JSON.stringify({ rtdb, firestore })}`);
} else {
  throw new Error(`unknown command: ${String(command)}`);
}
process.exit(0);
