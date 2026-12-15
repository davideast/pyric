import { initializeApp } from "firebase/app";
import { doc, getDoc, getFirestore } from "firebase/firestore";
import { getStorage, ref, uploadBytes } from "firebase/storage";

const app = initializeApp({
  apiKey: "demo-fake-key",
  appId: "demo",
  projectId: "demo-sw-entries",
  storageBucket: "demo-sw-entries.appspot.com",
});
const db = getFirestore(app);
const storage = getStorage(app);

async function activateWorker(scriptUrl, scope) {
  const registration = await navigator.serviceWorker.register(scriptUrl, {
    type: "module",
    scope,
  });
  const active =
    registration.active ??
    (await new Promise((resolve, reject) => {
      const worker = registration.installing ?? registration.waiting;
      if (!worker) {
        reject(new Error(`No installing/waiting worker for ${scriptUrl}`));
        return;
      }
      const onState = () => {
        if (worker.state === "activated") {
          worker.removeEventListener("statechange", onState);
          resolve(worker);
        } else if (worker.state === "redundant") {
          worker.removeEventListener("statechange", onState);
          reject(new Error(`Service worker became redundant: ${scriptUrl}`));
        }
      };
      worker.addEventListener("statechange", onState);
    }));
  return { registration, active };
}

async function queryWorker(scriptUrl, scope, command) {
  const { registration, active } = await activateWorker(scriptUrl, scope);
  try {
    return await new Promise((resolve, reject) => {
      const channel = new MessageChannel();
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${scriptUrl}`)), 15_000);
      channel.port1.onmessage = (event) => {
        clearTimeout(timer);
        resolve(event.data);
      };
      active.postMessage(command, [channel.port2]);
    });
  } finally {
    await registration.unregister();
  }
}

window.swProbe = {
  async prepareSandbox() {
    const snap = await getDoc(doc(db, "items/from-sw"));
    await uploadBytes(
      ref(storage, "public/hello.txt"),
      new TextEncoder().encode("hello from storage"),
      { contentType: "text/plain" },
    );
    return { firestoreSeeded: snap.exists() ? snap.data() : null };
  },
  readFromFirestoreSw() {
    return queryWorker("/sw-firestore.js", "/fs/", "read-firestore");
  },
  readFromStorageSw() {
    return queryWorker("/sw-storage.js", "/st/", "read-storage");
  },
};
