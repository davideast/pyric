import { initializeApp } from "firebase/app";
import { getBytes, getMetadata, getStorage, ref } from "firebase/storage";

const app = initializeApp({
  apiKey: "demo-fake-key",
  appId: "demo",
  projectId: "demo-sw-entries",
  storageBucket: "demo-sw-entries.appspot.com",
});
const storage = getStorage(app);

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("message", (event) => {
  if (event.data !== "read-storage") return;
  const replyPort = event.ports[0];
  const fileRef = ref(storage, "public/hello.txt");
  const work = Promise.all([getBytes(fileRef), getMetadata(fileRef)]).then(
    ([bytes, metadata]) => ({
      ok: true,
      text: new TextDecoder().decode(bytes),
      contentType: metadata.contentType,
    }),
    (err) => ({ ok: false, error: err?.code ?? err?.message ?? String(err) }),
  );
  event.waitUntil(work.then((result) => replyPort.postMessage(result)));
});
