import { initializeApp } from 'firebase/app';
import {
  collection,
  disableNetwork,
  doc,
  enableNetwork,
  getDoc,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  getFirestore,
  onSnapshot,
  setDoc,
  terminate,
} from 'firebase/firestore';

const app = initializeApp({
  apiKey: 'demo',
  appId: 'demo',
  projectId: 'demo-served-offline-writes',
});
const db = getFirestore(app);

let pendingWrite = null;
let writeSettled = false;
const events = [];
let stopListener = null;

async function catchCode(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
    return error?.code ?? String(error);
  }
}

async function waitFor(predicate, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

window.offlineApp = {
  async seed(id, data) {
    await setDoc(doc(db, 'items', id), data);
    return true;
  },

  async readDoc(id) {
    const snap = await getDoc(doc(db, 'items', id));
    return {
      exists: snap.exists(),
      data: snap.data() ?? null,
      fromCache: snap.metadata.fromCache,
      hasPendingWrites: snap.metadata.hasPendingWrites,
    };
  },

  async goOfflineAndStageWrite(id, data) {
    await disableNetwork(db);

    const coldDocCode = await catchCode(() => getDoc(doc(db, 'items/serverOnly')));
    const coldServerDocCode = await catchCode(() => getDocFromServer(doc(db, 'items/serverOnly')));
    const coldServerQueryCode = await catchCode(() => getDocsFromServer(collection(db, 'items')));
    const coldQuerySnap = await getDocs(collection(db, 'items'));

    const targetRef = doc(db, 'items', id);
    stopListener = onSnapshot(targetRef, { includeMetadataChanges: true }, (snap) => {
      events.push({
        exists: snap.exists(),
        data: snap.data() ?? null,
        fromCache: snap.metadata.fromCache,
        hasPendingWrites: snap.metadata.hasPendingWrites,
      });
    });

    writeSettled = false;
    pendingWrite = setDoc(targetRef, data).then(() => {
      writeSettled = true;
    });

    await waitFor(
      () => events.some((ev) => ev.exists && ev.hasPendingWrites),
      'pending offline snapshot',
    );
    // Give any unexpected online-flush microtasks/timers a beat before checking writeSettled.
    await new Promise((resolve) => setTimeout(resolve, 30));

    const localSnap = await getDoc(targetRef);
    const warmServerDocCode = await catchCode(() => getDocFromServer(targetRef));
    const offlineQuerySnap = await getDocs(collection(db, 'items'));

    return {
      coldDocCode,
      coldServerDocCode,
      coldServerQueryCode,
      coldQuerySize: coldQuerySnap.size,
      writeSettled,
      latestEvent: events.at(-1) ?? null,
      localRead: {
        exists: localSnap.exists(),
        data: localSnap.data() ?? null,
        fromCache: localSnap.metadata.fromCache,
        hasPendingWrites: localSnap.metadata.hasPendingWrites,
      },
      warmServerDocCode,
      offlineQueryIds: offlineQuerySnap.docs.map((d) => d.id),
    };
  },

  async goOnlineAndFlush() {
    await enableNetwork(db);
    if (pendingWrite !== null) {
      await pendingWrite;
    }
    await waitFor(
      () => {
        const last = events.at(-1);
        return last !== undefined && last.exists && !last.fromCache && !last.hasPendingWrites;
      },
      'synced online snapshot',
    );
    stopListener?.();
    return {
      writeSettled,
      latestEvent: events.at(-1) ?? null,
    };
  },

  async terminateAndCheckRefs() {
    await terminate(db);
    const postRef = doc(db, 'items/after-terminate');
    const postReadCode = await catchCode(() => getDoc(postRef));
    return {
      postPath: postRef.path,
      postReadCode,
    };
  },
};
