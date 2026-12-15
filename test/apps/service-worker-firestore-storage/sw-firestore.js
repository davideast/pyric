import { initializeApp } from "firebase/app";
import { doc, getDoc, getFirestore } from "firebase/firestore";

const app = initializeApp({
  apiKey: "demo-fake-key",
  appId: "demo",
  projectId: "demo-sw-entries",
  storageBucket: "demo-sw-entries.appspot.com",
});
const db = getFirestore(app);

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("message", (event) => {
  if (event.data !== "read-firestore") return;
  const replyPort = event.ports[0];
  const work = getDoc(doc(db, "items/from-sw")).then(
    (snap) => ({ ok: true, exists: snap.exists(), data: snap.data() ?? null }),
    (err) => ({ ok: false, error: err?.code ?? err?.message ?? String(err) }),
  );
  event.waitUntil(work.then((result) => replyPort.postMessage(result)));
});
