// Exercises missing-index enforcement on the Node host when firebase.json
// references firestore.indexes.json (FL-30). Logs one outcome per line.
import { initializeApp, deleteApp } from "firebase/app";
import { getFirestore, doc, setDoc, getDocs, collection, query, where, getAggregateFromServer, sum } from "firebase/firestore";
import { initializeApp as initializeAdminApp, deleteApp as deleteAdminApp } from "firebase-admin/app";
import { getFirestore as getAdminFirestore } from "firebase-admin/firestore";

const app = initializeApp({ apiKey: "demo", appId: "demo", projectId: "demo-app" });
const adminApp = initializeAdminApp({ projectId: "demo-app" });

async function outcome(name, run) {
  try {
    console.log(`${name} ${JSON.stringify({ ok: true, value: (await run()) ?? null })}`);
  } catch (error) {
    console.log(`${name} ${JSON.stringify({ ok: false, code: error?.code ?? null, message: String(error?.message ?? error) })}`);
  }
}

const db = getFirestore(app);
await setDoc(doc(db, "server/idx/twoRange/p"), { a: 2, b: 1 });
await setDoc(doc(db, "server/idx/twoRange/q"), { a: 1, b: 2 });

await outcome("index.control", async () =>
  (await getDocs(query(collection(db, "server/idx/twoRange"), where("a", ">", 0)))).docs.map((d) => d.id));
await outcome("index.twoRange", async () =>
  (await getDocs(query(collection(db, "server/idx/twoRange"), where("b", ">", 0), where("a", ">", 0)))).docs.map((d) => d.id));
await outcome("index.multiAgg", async () =>
  (await getAggregateFromServer(collection(db, "server/idx/twoRange"), { sa: sum("a"), sb: sum("b") })).data());
await outcome("index.adminTwoRange", async () =>
  (await getAdminFirestore(adminApp).collection("server/idx/twoRange").where("b", ">", 0).where("a", ">", 0).get()).docs.map((d) => d.id));

await deleteApp(app);
await deleteAdminApp(adminApp);
console.log("missing-index done");
