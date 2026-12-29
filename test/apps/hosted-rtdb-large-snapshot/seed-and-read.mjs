import { initializeApp as initializeClient, deleteApp as deleteClientApp } from "firebase/app";
import { getDatabase, ref, get, set, setWithPriority, query, orderByChild, onValue } from "firebase/database";
import { initializeApp as initializeAdmin, deleteApp as deleteAdminApp } from "firebase-admin/app";
import { getDatabase as getAdminDatabase } from "firebase-admin/database";

const MiB = 1024 * 1024;
const config = { projectId: "demo-app", databaseURL: "https://demo-app-default-rtdb.firebaseio.com" };
const clientApp = initializeClient({ apiKey: "demo", appId: "demo", ...config });
const adminApp = initializeAdmin(config);
const db = getDatabase(clientApp);
const adminDb = getAdminDatabase(adminApp);

const partA = "a".repeat(5 * MiB);
const partB = "b".repeat(6 * MiB);
const partC = "c".repeat(6 * MiB);

// Seed three children totaling 17 MiB (each under the 10 MiB leaf cap).
await adminDb.ref("items/large/partA").set(partA);
await adminDb.ref("items/large/partB").set(partB);
await adminDb.ref("items/large/partC").set(partC);

// Seed structured node with array-coerced keys and explicit priorities.
await set(ref(db, "items/structured/tags"), { "0": "one", "2": "three" });
await setWithPriority(ref(db, "items/structured/ranked/first"), { score: 20 }, 10);
await setWithPriority(ref(db, "items/structured/ranked/second"), { score: 10 }, 2);

const adminLarge = await adminDb.ref("items/large").get();
const adminLargeVal = adminLarge.val();
const adminKeys = [];
adminLarge.forEach((child) => {
  adminKeys.push(child.key);
});

const clientLarge = await get(ref(db, "items/large"));
const clientLargeVal = clientLarge.val();

const listened = await new Promise((resolve, reject) => {
  const unsub = onValue(
    ref(db, "items/large"),
    (snap) => {
      unsub();
      const val = snap.val();
      resolve({
        exists: snap.exists(),
        totalLen: (val?.partA?.length ?? 0) + (val?.partB?.length ?? 0) + (val?.partC?.length ?? 0),
      });
    },
    (err) => {
      unsub();
      reject(err);
    },
  );
});

const adminOrdered = await adminDb.ref("items/structured/ranked").orderByChild("score").get();
const adminOrderedKeys = [];
adminOrdered.forEach((child) => {
  adminOrderedKeys.push(child.key);
});

const clientOrdered = await get(query(ref(db, "items/structured/ranked"), orderByChild("score")));
const clientOrderedKeys = [];
clientOrdered.forEach((child) => {
  clientOrderedKeys.push(child.key);
});

const adminTags = await adminDb.ref("items/structured/tags").get();
const clientTags = await get(ref(db, "items/structured/tags"));

// Verify compact listener updates still deliver when exportValue is omitted.
const seenCounts = [];
await new Promise((resolve, reject) => {
  let triggered = false;
  const unsub = onValue(
    ref(db, "items/live"),
    (snap) => {
      const count = snap.val()?.count ?? null;
      seenCounts.push(count);
      if (!triggered) {
        triggered = true;
        set(ref(db, "items/live"), { count: 1 }).then(() => set(ref(db, "items/live"), { count: 2 })).catch(reject);
      } else if (count === 2) {
        unsub();
        resolve();
      }
    },
    (err) => {
      unsub();
      reject(err);
    },
  );
});
const adminChildChanged = await new Promise((resolve, reject) => {
  const refLive = adminDb.ref("items/live");
  const handler = (snap) => {
    if (snap.key === "count" && snap.val() === 3) {
      refLive.off("child_changed", handler);
      resolve({ key: snap.key, val: snap.val(), exportVal: snap.exportVal() });
    }
  };
  refLive.on("child_changed", handler, reject);
  // Wait one round-trip so the host has registered the child_changed
  // subscription before mutating `count`.
  refLive.once("value").then(() => refLive.child("count").set(3)).catch(reject);
});

// Single ~20 MiB admin write across 4 children must pass the bridge frame limit.
await adminDb.ref("items/bulk").set({
  k1: "x".repeat(5 * MiB),
  k2: "y".repeat(5 * MiB),
  k3: "z".repeat(5 * MiB),
  k4: "w".repeat(5 * MiB),
});
const bulkSnap = await adminDb.ref("items/bulk").get();
const bulkVal = bulkSnap.val();
const bulkTotal =
  (bulkVal?.k1?.length ?? 0) +
  (bulkVal?.k2?.length ?? 0) +
  (bulkVal?.k3?.length ?? 0) +
  (bulkVal?.k4?.length ?? 0);

console.log(
  `RESULT ${JSON.stringify({
    adminLarge: {
      exists: adminLarge.exists(),
      keys: adminKeys,
      totalLen: (adminLargeVal?.partA?.length ?? 0) + (adminLargeVal?.partB?.length ?? 0) + (adminLargeVal?.partC?.length ?? 0),
    },
    clientLarge: {
      exists: clientLarge.exists(),
      totalLen: (clientLargeVal?.partA?.length ?? 0) + (clientLargeVal?.partB?.length ?? 0) + (clientLargeVal?.partC?.length ?? 0),
    },
    listened,
    adminOrderedKeys,
    clientOrderedKeys,
    adminTagsExport: adminTags.exportVal(),
    clientTagsExport: clientTags.exportVal(),
    seenCounts,
    adminChildChanged,
    bulkTotal,
  })}`,
);

await deleteClientApp(clientApp);
await deleteAdminApp(adminApp);
