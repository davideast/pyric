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
<head><meta charset="utf-8"><title>TabSync Multi-Iframe CSP</title></head>
<body>
  <iframe id="frame-1" name="frame-1" src="/frame.html?id=frame-1"></iframe>
  <iframe id="frame-2" name="frame-2" src="/frame.html?id=frame-2"></iframe>
  <script type="module">
    window.mountLateFrame = (id) => new Promise((resolve, reject) => {
      const iframe = document.createElement('iframe');
      iframe.id = id;
      iframe.name = id;
      iframe.src = '/frame.html?id=' + encodeURIComponent(id);
      iframe.addEventListener('load', () => resolve(id), { once: true });
      iframe.addEventListener('error', () => reject(new Error('Failed loading ' + id)), { once: true });
      document.body.appendChild(iframe);
    });
  </script>
</body>
</html>`;

const FRAME_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>TabSync Frame</title></head>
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
} from '/pyric.esm.min.js';

const params = new URLSearchParams(location.search);
const frameId = params.get('id') || 'frame';

const sandbox = initializeSandbox();
databaseSandbox.setDefaultPolicy(sandbox, 'allow');

const db = database.getDatabase(sandbox);
const analyticsDb = database.getDatabase(sandbox, 'https://analytics.firebaseio.com');
databaseSandbox.setDefaultPolicy(analyticsDb, 'allow');

const fs = firestore.getFirestore(sandbox);
const authHandle = auth.getAuth(sandbox);

const rtdbUpdates = [];
const analyticsUpdates = [];
const firestoreBatchSnapshots = [];

database.onValue(database.ref(db, 'rooms/lobby'), (snap) => {
  rtdbUpdates.push(snap.val());
});
database.onValue(database.ref(analyticsDb, 'stats/views'), (snap) => {
  analyticsUpdates.push(snap.val());
});
firestore.onSnapshot(firestore.collection(fs, 'cards'), (snap) => {
  const docs = {};
  for (const d of snap.docs) docs[d.id] = d.data();
  firestoreBatchSnapshots.push(docs);
});

const disableTabSync = sandbox.enableTabSync({
  channel: new BroadcastChannel('pyric:tabsync:multi-iframe-csp'),
  originId: frameId,
});

window.__frameApi = {
  frameId,
  disableTabSync,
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
        if (directive.includes('worker-src')) {
          done({ blocked: true, directive });
        }
      };
      window.addEventListener('securitypolicyviolation', onViolation);
      try {
        const blobUrl = URL.createObjectURL(
          new Blob(['self.postMessage("ran");'], { type: 'text/javascript' }),
        );
        const w = new Worker(blobUrl);
        w.addEventListener('message', () => {
          w.terminate();
          done({ blocked: false, directive: null });
        });
        w.addEventListener('error', () => {
          w.terminate();
          done({ blocked: true, directive: 'worker-error' });
        });
      } catch (err) {
        done({ blocked: true, directive: String(err) });
      }
      setTimeout(() => done({ blocked: false, directive: 'timeout' }), 3000);
    });
  },
  async setRtdb(path, value) {
    await database.set(database.ref(db, path), value);
  },
  async getRtdb(path) {
    return (await database.get(database.ref(db, path))).val();
  },
  async setAnalyticsRtdb(path, value) {
    await database.set(database.ref(analyticsDb, path), value);
  },
  async getAnalyticsRtdb(path) {
    return (await database.get(database.ref(analyticsDb, path))).val();
  },
  async commitFirestoreBatch(entries) {
    const batch = firestore.writeBatch(fs);
    for (const entry of entries) {
      batch.set(firestore.doc(fs, entry.path), entry.data);
    }
    await batch.commit();
  },
  async getFirestoreDoc(path) {
    const snap = await firestore.getDoc(firestore.doc(fs, path));
    return snap.exists() ? snap.data() : null;
  },
  async signUpEmail(email, password) {
    const cred = await auth.createUserWithEmailAndPassword(authHandle, email, password);
    return { uid: cred.user.uid, email: cred.user.email };
  },
  createPoolUser(uid, email, password) {
    const rec = auth.sandbox.createUser(authHandle, { uid, email, password });
    return { uid: rec.uid, email: rec.email };
  },
  async signInEmail(email, password) {
    const cred = await auth.signInWithEmailAndPassword(authHandle, email, password);
    return { uid: cred.user.uid, email: cred.user.email };
  },
  currentUser() {
    const u = authHandle.currentUser;
    return u ? { uid: u.uid, email: u.email } : null;
  },
  listUsers() {
    return auth.sandbox.listUsers(authHandle).map((u) => ({ uid: u.uid, email: u.email }));
  },
  getRtdbUpdates() {
    return rtdbUpdates;
  },
  getAnalyticsUpdates() {
    return analyticsUpdates;
  },
  getFirestoreBatchSnapshots() {
    return firestoreBatchSnapshots;
  },
  clearFirestoreBatchSnapshots() {
    firestoreBatchSnapshots.length = 0;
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
