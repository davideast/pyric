import { initializeApp } from "firebase/app";
import { getAuth, signInAnonymously } from "firebase/auth";
import {
  collection,
  doc,
  getDocs,
  getFirestore,
  increment,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";

const app = initializeApp({
  apiKey: "demo",
  appId: "demo",
  projectId: "demo-app",
});
const auth = getAuth(app);
const db = getFirestore(app);

function largeBulk() {
  const bulk = {};
  for (let i = 0; i < 400; i += 1) {
    bulk[`k${i}`] = "x".repeat(200);
  }
  return bulk;
}

async function expectDenied(fn) {
  try {
    await fn();
    return "allowed";
  } catch (error) {
    return error?.code ?? String(error);
  }
}

window.repro = {
  signIn: async () => (await signInAnonymously(auth)).user.uid,
  runSession: async () => {
    const uid = auth.currentUser.uid;
    const bulk = largeBulk();

    // Allowed large-payload write with serverTimestamp() == request.time.
    await setDoc(doc(db, "docs/large"), {
      owner: uid,
      stage: "open",
      createdAt: serverTimestamp(),
      bulk,
    });

    // Seed baseline documents for the four RPL-1 writes + plain-update control.
    await setDoc(doc(db, "docs/replace"), {
      owner: uid,
      stage: "open",
      secret: "drop-me",
      createdAt: serverTimestamp(),
    });
    await setDoc(doc(db, "docs/inc"), {
      owner: uid,
      stage: "open",
      count: 2,
      createdAt: serverTimestamp(),
    });
    await setDoc(doc(db, "docs/dot"), {
      owner: uid,
      stage: "open",
      nested: { keep: 1, label: "v1" },
      createdAt: serverTimestamp(),
    });
    await setDoc(doc(db, "docs/merge"), {
      owner: uid,
      stage: "open",
      nested: { keep: 1, label: "v1" },
      createdAt: serverTimestamp(),
    });
    await setDoc(doc(db, "docs/plain"), {
      owner: uid,
      stage: "open",
      createdAt: serverTimestamp(),
    });

    // Four RPL-1 denied writes + plain-update control.
    const denials = {
      replace: await expectDenied(() =>
        setDoc(doc(db, "docs/replace"), { owner: uid, stage: "closed" }),
      ),
      inc: await expectDenied(() =>
        updateDoc(doc(db, "docs/inc"), { count: increment(5), stage: "closed" }),
      ),
      dot: await expectDenied(() =>
        updateDoc(doc(db, "docs/dot"), { "nested.label": "v2", stage: "closed" }),
      ),
      merge: await expectDenied(() =>
        setDoc(doc(db, "docs/merge"), { nested: { label: "v2" }, stage: "closed" }, { merge: true }),
      ),
      plain: await expectDenied(() =>
        updateDoc(doc(db, "docs/plain"), { stage: "closed" }),
      ),
    };

    // Committed batch using getAfter() and serverTimestamp() == request.time.
    const batch = writeBatch(db);
    batch.set(doc(db, "batchItems/b1"), { updatedAt: serverTimestamp(), bulk });
    batch.set(doc(db, "batchAudit/a1"), { ok: true });
    await batch.commit();

    // Allowed provable list query.
    await setDoc(doc(db, "posts/p1"), { visibility: "public", tenantId: "acme" });
    const snap = await getDocs(
      query(collection(db, "posts"), where("visibility", "==", "public")),
    );

    return { denials, postCount: snap.size };
  },
};
