import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const pyricBrowserBundle = readFileSync(
  fileURLToPath(import.meta.resolve('pyric/browser')),
  'utf8',
);

const CSP = "worker-src 'none'";
const port = Number(process.argv[2] ?? '0');

const INDEX_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>TabSync Convergence CSP</title></head>
<body>
  <iframe id="frame-1" name="frame-1" src="/frame.html?id=frame-1"></iframe>
  <iframe id="frame-2" name="frame-2" src="/frame.html?id=frame-2"></iframe>
  <script type="module">
    const observerChannel = new BroadcastChannel('pyric:tabsync:convergence-csp');
    const raceChannel = new BroadcastChannel('pyric:test:race-trigger');
    const observedMessages = [];
    observerChannel.addEventListener('message', (ev) => {
      observedMessages.push(ev.data);
    });

    window.getObservedMessages = () => observedMessages.slice();
    window.clearObservedMessages = () => { observedMessages.length = 0; };
    window.triggerRace = (round) => {
      raceChannel.postMessage({ round });
    };
    window.mountFrame = (id) => new Promise((resolve, reject) => {
      const existing = document.getElementById(id);
      if (existing) existing.remove();
      const iframe = document.createElement('iframe');
      iframe.id = id;
      iframe.name = id;
      iframe.src = '/frame.html?id=' + encodeURIComponent(id) + '&t=' + Date.now();
      iframe.addEventListener('load', () => resolve(id), { once: true });
      iframe.addEventListener('error', () => reject(new Error('Failed loading ' + id)), { once: true });
      document.body.appendChild(iframe);
    });
    window.unmountFrame = (id) => {
      const el = document.getElementById(id);
      if (el) el.remove();
    };
  </script>
</body>
</html>`;

const FRAME_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>TabSync Convergence Frame</title></head>
<body>
  <script type="module" src="/frame.js"></script>
</body>
</html>`;

const FRAME_JS = `import {
  initializeSandbox,
  auth,
  database,
  databaseSandbox,
  firestore,
  firestoreSandbox,
} from '/pyric.esm.min.js';

const params = new URLSearchParams(location.search);
const frameId = params.get('id') || 'frame';

const sandbox = initializeSandbox();
databaseSandbox.setDefaultPolicy(sandbox, 'allow');

// Every iframe seeds the exact same startup fixture at load BEFORE enabling tab sync.
firestoreSandbox.seedDocuments(sandbox, {
  'shared/doc': { value: 'seed', writer: 'seed', round: 0 },
  'log/seed-only': { seeded: true },
});
databaseSandbox.setData(sandbox, {
  '/shared/state': { value: 'seed', writer: 'seed', round: 0 },
  '/log/seedOnly': true,
});

const fs = firestore.getFirestore(sandbox);
const db = database.getDatabase(sandbox);
const authHandle = auth.getAuth(sandbox);

auth.sandbox.seedUsers(authHandle, [
  { uid: 'seed-user', email: 'seed@example.com', password: 'seed-password', displayName: 'SeedUser' },
]);

const sharedDocSnapshots = [];
const sharedRtdbSnapshots = [];
const logDocSnapshots = [];

firestore.onSnapshot(firestore.doc(fs, 'shared/doc'), (snap) => {
  sharedDocSnapshots.push(snap.exists() ? snap.data() : null);
});
firestore.onSnapshot(firestore.collection(fs, 'log'), (snap) => {
  const map = {};
  for (const d of snap.docs) map[d.id] = d.data();
  logDocSnapshots.push(map);
});
database.onValue(database.ref(db, 'shared/state'), (snap) => {
  sharedRtdbSnapshots.push(snap.val());
});

// Count outgoing BroadcastChannel posts while delegating to a real BroadcastChannel.
const rawChannel = new BroadcastChannel('pyric:tabsync:convergence-csp');
const postedMessages = [];
const countedChannel = {
  postMessage(msg) {
    postedMessages.push({ kind: msg?.kind, origin: msg?.origin, stamp: msg?.stamp });
    rawChannel.postMessage(msg);
  },
  addEventListener(type, listener) {
    rawChannel.addEventListener(type, listener);
  },
  removeEventListener(type, listener) {
    rawChannel.removeEventListener(type, listener);
  },
  close() {
    rawChannel.close();
  },
};

const syncHandle = sandbox.enableTabSync({
  channel: countedChannel,
  originId: frameId,
  waitForPeerMs: 150,
});

// Participate in synchronized simultaneous writes for frame-1 and frame-2.
const raceChannel = new BroadcastChannel('pyric:test:race-trigger');
let completedRaces = 0;
raceChannel.addEventListener('message', async (ev) => {
  if (frameId !== 'frame-1' && frameId !== 'frame-2') return;
  const round = ev.data?.round;
  if (typeof round !== 'number') return;
  await Promise.all([
    firestore.setDoc(firestore.doc(fs, 'shared/doc'), {
      value: 'race-' + round + '-' + frameId,
      writer: frameId,
      round,
    }),
    database.set(database.ref(db, 'shared/state'), {
      value: 'race-' + round + '-' + frameId,
      writer: frameId,
      round,
    }),
  ]);
  completedRaces += 1;
});
window.addEventListener('pagehide', () => {
  raceChannel.close();
});

window.__frameApi = {
  frameId,
  waitReady() {
    return syncHandle.ready;
  },
  probeWorkerBlocked() {
    return new Promise((resolve) => {
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        window.removeEventListener('securitypolicyviolation', onViolation);
        resolve(result);
      };
      const onViolation = (ev) => {
        const directive = ev.effectiveDirective || ev.violatedDirective || '';
        if (directive.includes('worker-src')) done({ blocked: true, directive });
      };
      window.addEventListener('securitypolicyviolation', onViolation);
      try {
        const blobUrl = URL.createObjectURL(
          new Blob(['self.postMessage("ran");'], { type: 'text/javascript' }),
        );
        const w = new Worker(blobUrl);
        w.addEventListener('message', () => { w.terminate(); done({ blocked: false, directive: null }); });
        w.addEventListener('error', () => { w.terminate(); done({ blocked: true, directive: 'worker-error' }); });
      } catch (err) {
        done({ blocked: true, directive: String(err) });
      }
      setTimeout(() => done({ blocked: false, directive: 'timeout' }), 3000);
    });
  },
  async setFirestoreDoc(path, data) {
    await firestore.setDoc(firestore.doc(fs, path), data);
  },
  async deleteFirestoreDoc(path) {
    await firestore.deleteDoc(firestore.doc(fs, path));
  },
  async getFirestoreDoc(path) {
    const snap = await firestore.getDoc(firestore.doc(fs, path));
    return snap.exists() ? snap.data() : null;
  },
  snapshotFirestore() {
    return firestoreSandbox.snapshotDocuments(sandbox);
  },
  async setRtdb(path, value) {
    await database.set(database.ref(db, path), value);
  },
  async removeRtdb(path) {
    await database.remove(database.ref(db, path));
  },
  async getRtdb(path) {
    return (await database.get(database.ref(db, path))).val();
  },
  updateSeedUserName(displayName) {
    auth.sandbox.updateUser(authHandle, 'seed-user', { displayName });
  },
  getSeedUserName() {
    return auth.sandbox.listUsers(authHandle).find((u) => u.uid === 'seed-user')?.displayName ?? null;
  },
  getCompletedRaces() {
    return completedRaces;
  },
  getPostedMessages() {
    return postedMessages.slice();
  },
  getSharedDocSnapshots() {
    return sharedDocSnapshots.slice();
  },
  clearSharedDocSnapshots() {
    sharedDocSnapshots.length = 0;
  },
  getSharedRtdbSnapshots() {
    return sharedRtdbSnapshots.slice();
  },
  getLogDocSnapshots() {
    return logDocSnapshots.slice();
  },
};
`;

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  res.setHeader('Content-Security-Policy', CSP);

  if (url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(INDEX_HTML);
    return;
  }
  if (url.pathname === '/frame.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(FRAME_HTML);
    return;
  }
  if (url.pathname === '/frame.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(FRAME_JS);
    return;
  }
  if (url.pathname === '/pyric.esm.min.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(pyricBrowserBundle);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

server.listen(port, '127.0.0.1', () => {
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr !== null ? addr.port : port;
  console.log(`READY http://127.0.0.1:${actualPort}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
