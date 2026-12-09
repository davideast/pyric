// Runs under `node --import @pyric/cli/register` against the hosted dev server.
// Writes non-finite floats, -0, increment(NaN), and sentinel-shaped plain user
// maps through both `firebase/firestore` and `firebase-admin/firestore`, then
// reads them back from the host and logs structured JSON lines.
import { initializeApp as initializeClient, deleteApp } from "firebase/app";
import {
  collection,
  doc,
  getDocFromServer,
  getDocsFromServer,
  getFirestore,
  increment,
  query,
  serverTimestamp,
  setDoc,
  where,
} from "firebase/firestore";
import { initializeApp as initializeAdmin } from "firebase-admin/app";
import { FieldValue as AdminFieldValue, getFirestore as getAdminFirestore } from "firebase-admin/firestore";

function tagNumber(value) {
  if (Number.isNaN(value)) return "NaN";
  if (Object.is(value, -0)) return "-0";
  if (value === Infinity) return "Infinity";
  if (value === -Infinity) return "-Infinity";
  return value;
}

const config = { projectId: "demo-app" };
const client = initializeClient({ apiKey: "demo", appId: "demo", ...config });
const db = getFirestore(client);
const adminDb = getAdminFirestore(initializeAdmin(config));

// 1. Non-finite values, -0, where('v', '==', NaN), and increment(NaN).
const nums = collection(db, "nums");
await setDoc(doc(nums, "nan"), { v: Number.NaN });
await setDoc(doc(nums, "inf"), { v: Number.POSITIVE_INFINITY });
await setDoc(doc(nums, "ninf"), { v: Number.NEGATIVE_INFINITY });
await setDoc(doc(nums, "neg0"), { v: -0 });
await setDoc(doc(nums, "nul"), { v: null });
await setDoc(doc(nums, "incNan"), { v: increment(Number.NaN) });

const readNums = {};
for (const id of ["nan", "inf", "ninf", "neg0", "nul", "incNan"]) {
  const snap = await getDocFromServer(doc(nums, id));
  readNums[id] = tagNumber(snap.data()?.v);
}
const eqNaNIds = (await getDocsFromServer(query(nums, where("v", "==", Number.NaN))))
  .docs.map((d) => d.id)
  .sort();
console.log(`client.nums ${JSON.stringify({ read: readNums, eqNaN: eqNaNIds })}`);

// 2. Client SDK plain user maps shaped like __sentinel and __type sentinels.
const lookalikeRef = doc(db, "lookalikes", "client");
await setDoc(lookalikeRef, {
  fakeInc: { __sentinel: "increment", n: 5 },
  fakeIncBare: { __sentinel: "increment" },
  fakeDel: { __sentinel: "deleteField" },
  fakeTs: { __type: "serverTimestamp" },
  fakeMax: { __sentinel: "maximum", n: "text" },
  realInc: increment(3),
});
const clientLookalike = (await getDocFromServer(lookalikeRef)).data();
console.log(`client.lookalikes ${JSON.stringify(clientLookalike)}`);

// 3. Admin SDK remote writes of sentinel-shaped maps, non-finite numbers, and FieldValue identity.
const adminRef = adminDb.doc("lookalikes/admin");
await adminRef.set({
  fakeInc: { __sentinel: "increment", n: 5 },
  fakeDel: { __sentinel: "deleteField" },
  fakeTs: { __type: "serverTimestamp" },
  fakeTsMarker: { __type: "timestamp", seconds: 1, nanos: 0 },
  realInc: AdminFieldValue.increment(4),
  nanVal: Number.NaN,
  negZero: -0,
});
const adminData = (await adminRef.get()).data();
console.log(
  `admin.lookalikes ${JSON.stringify({
    fakeInc: adminData?.fakeInc,
    fakeDel: adminData?.fakeDel,
    fakeTs: adminData?.fakeTs,
    fakeTsMarker: adminData?.fakeTsMarker,
    realInc: adminData?.realInc,
    nanVal: tagNumber(adminData?.nanVal),
    negZero: tagNumber(adminData?.negZero),
    tsInstanceOf: AdminFieldValue.serverTimestamp() instanceof AdminFieldValue,
    tsIsEqual:
      typeof AdminFieldValue.serverTimestamp().isEqual === "function" &&
      AdminFieldValue.serverTimestamp().isEqual(AdminFieldValue.serverTimestamp()),
    webTsIsEqual: serverTimestamp().isEqual(serverTimestamp()),
  })}`,
);

await deleteApp(client);
process.exit(0);
