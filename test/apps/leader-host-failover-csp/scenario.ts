// 3-iframe Playwright scenario running the 4 packed split classic-script IIFE
// bundles (pyric-rules, pyric-core, pyric-auth-rtdb, pyric-leader) inline under
// strict CSP with `worker-src 'none'` and `connect-src 'none'`. Verifies:
//   1. Each bundle is <= 512 KiB and the 4-file total is <= 1.5 MiB.
//   2. Worker and SharedWorker are blocked by CSP, and 3 same-origin iframes
//      elect 1 leader and 2 followers over Web Locks + BroadcastChannel.
//   3. Competing `runTransaction` increments on `items/counter` across all 3
//      iframes produce the exact final count.
//   4. Destroying the leader iframe mid-run elects a new leader at a higher
//      term with zero lost committed writes, resubscribed `onSnapshot`
//      listeners, preserved Firestore/RTDB rules (zero `connect-src` CSP
//      violations on denial), preserved RTDB data, and a restored Auth session.
//   5. A replacement 3rd iframe joins and completes another competing
//      transaction round, and an opaque-origin `srcdoc` iframe falls back
//      cleanly to `mode: 'in-page'`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import type { Frame } from '@playwright/test';
import { scenario } from '../driver.ts';

const PYRIC_FILES = [
  'pyric-rules.iife.min.js',
  'pyric-core.iife.min.js',
  'pyric-auth-rtdb.iife.min.js',
] as const;
const LEADER_FILE = 'pyric-leader.iife.min.js';

const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = Math.floor(1.5 * 1024 * 1024);
const FRAME_CSP = "default-src 'none'; script-src 'unsafe-inline'; worker-src 'none'; connect-src 'none'";
const PARENT_CSP = `${FRAME_CSP}; frame-src 'self'`;
const PROBE_PATH = '/blocked-worker-probe.js';

const FIRESTORE_RULES = [
  "rules_version = '2';",
  'service cloud.firestore {',
  '  match /databases/{database}/documents {',
  '    match /items/{id} { allow read, write: if true; }',
  '    match /private/{id} { allow read, write: if request.auth != null; }',
  '  }',
  '}',
].join('\n');

const RTDB_RULES = {
  rules: {
    items: { '.read': true, '.write': true },
    users: {
      $uid: {
        '.read': 'auth != null && auth.uid == $uid',
        '.write': 'auth != null && auth.uid == $uid',
      },
    },
  },
};

interface FrameState {
  id: string;
  mode: string;
  role: string;
  connection: string;
  leaderId: string | null;
  term: number;
  fallbackReason: string | null;
}

interface CspViolation {
  directive: string;
  blockedURI: string;
}

function buildParentHtml(): string {
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8"><title>Leader Host CSP</title></head><body>',
    '<script>',
    'window.__cspViolations = [];',
    'document.addEventListener("securitypolicyviolation", function(ev) {',
    '  window.__cspViolations.push({ directive: ev.effectiveDirective, blockedURI: ev.blockedURI });',
    '});',
    'window.__mountFrame = function(id) {',
    '  var el = document.createElement("iframe");',
    '  el.id = id;',
    '  el.name = id;',
    '  el.src = "/frame.html?id=" + encodeURIComponent(id);',
    '  document.body.appendChild(el);',
    '};',
    'window.__removeFrame = function(id) {',
    '  var el = document.getElementById(id);',
    '  if (el) el.remove();',
    '};',
    'window.__mountFrame("frame-1");',
    'window.__mountFrame("frame-2");',
    'window.__mountFrame("frame-3");',
    '</script>',
    '</body></html>',
  ].join('\n');
}

function buildFrameHtml(scriptTags: string): string {
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8"><title>Leader Frame</title></head><body>',
    '<script>',
    'window.__cspViolations = [];',
    'document.addEventListener("securitypolicyviolation", function(ev) {',
    '  window.__cspViolations.push({ directive: ev.effectiveDirective, blockedURI: ev.blockedURI });',
    '});',
    '</script>',
    scriptTags,
    '<script>',
    '(function() {',
    '  var params = new URLSearchParams(location.search);',
    '  var frameId = params.get("id") || "frame";',
    '  var L = window.Pyric.leader;',
    '  var session = L.connect({ name: "csp-scenario", clientId: frameId });',
    '  var rtdb = L.database.getDatabase(session.db);',
    '  var auth = null;',
    '  var snaps = [];',
    '  var unsub = null;',
    '  var midRun = null;',
    '  function probeCtor(Ctor) {',
    '    return new Promise(function(resolve) {',
    '      if (typeof Ctor !== "function") { resolve(true); return; }',
    '      var done = false;',
    '      function finish(v) { if (!done) { done = true; resolve(v); } }',
    '      try {',
    `        var w = new Ctor("${PROBE_PATH}");`,
    '        w.onerror = function(ev) { if (ev && ev.preventDefault) ev.preventDefault(); finish(true); };',
    '        setTimeout(function() { finish(false); }, 1000);',
    '      } catch (_err) { finish(true); }',
    '    });',
    '  }',
    '  async function incrementOnce(opId) {',
    '    var ref = L.firestore.doc(session.db, "items/counter");',
    '    for (var retry = 0; retry < 5; retry += 1) {',
    '      try {',
    '        return await L.firestore.runTransaction(session.db, async function(txn) {',
    '          var snap = await txn.get(ref);',
    '          var data = snap.exists() ? snap.data() : { count: 0, applied: {} };',
    '          var applied = Object.assign({}, data.applied || {});',
    '          if (applied[opId]) return data.count;',
    '          applied[opId] = true;',
    '          var next = (data.count || 0) + 1;',
    '          txn.set(ref, { count: next, applied: applied });',
    '          return next;',
    '        }, { maxAttempts: 10 });',
    '      } catch (err) {',
    '        if (err && err.code === "unavailable" && retry < 4) {',
    '          await new Promise(function(r) { setTimeout(r, 50); });',
    '          continue;',
    '        }',
    '        throw err;',
    '      }',
    '    }',
    '  }',
    '  window.__api = {',
    '    ready: function() { return session.ready; },',
    '    state: function() {',
    '      return {',
    '        id: frameId, mode: session.mode, role: session.role,',
    '        connection: session.connection, leaderId: session.leaderId,',
    '        term: session.term, fallbackReason: session.fallbackReason,',
    '      };',
    '    },',
    '    probeWorkers: async function() {',
    '      var workerBlocked = await probeCtor(window.Worker);',
    '      var sharedWorkerBlocked = await probeCtor(window.SharedWorker);',
    '      return { workerBlocked: workerBlocked, sharedWorkerBlocked: sharedWorkerBlocked };',
    '    },',
    '    setRules: async function(fsRules, dbRules) {',
    '      var fs = await L.firestore.setFirestoreRules(session.db, fsRules);',
    '      var db = await L.database.setRules(session.db, dbRules);',
    '      return { fsOk: fs.ok, dbOk: db.ok };',
    '    },',
    '    setDoc: function(path, data) { return L.firestore.setDoc(L.firestore.doc(session.db, path), data); },',
    '    trySetDoc: async function(path, data) {',
    '      try { await L.firestore.setDoc(L.firestore.doc(session.db, path), data); return "ok"; }',
    '      catch (err) { return (err && err.code) || "error"; }',
    '    },',
    '    getDoc: async function(path) {',
    '      var s = await L.firestore.getDoc(L.firestore.doc(session.db, path));',
    '      return s.exists() ? s.data() : null;',
    '    },',
    '    watchCounter: function() {',
    '      unsub = L.firestore.onSnapshot(L.firestore.doc(session.db, "items/counter"), function(s) {',
    '        if (s.exists()) snaps.push(s.data().count);',
    '      });',
    '    },',
    '    snapshots: function() { return snaps.slice(); },',
    '    setRtdb: function(path, val) { return L.database.set(L.database.ref(rtdb, path), val); },',
    '    trySetRtdb: async function(path, val) {',
    '      try { await L.database.set(L.database.ref(rtdb, path), val); return "ok"; }',
    '      catch (err) { return (err && err.code) || "error"; }',
    '    },',
    '    getRtdb: async function(path) { return (await L.database.get(L.database.ref(rtdb, path))).val(); },',
    '    signUp: async function(email, password) {',
    '      auth = L.auth.getAuth(session.db);',
    '      var cred = await L.auth.createUserWithEmailAndPassword(auth, email, password);',
    '      return cred.user.uid;',
    '    },',
    '    currentUid: function() { return auth && auth.currentUser ? auth.currentUser.uid : null; },',
    '    incrementMany: async function(prefix, count) {',
    '      for (var i = 1; i <= count; i += 1) { await incrementOnce(prefix + "-" + i); }',
    '    },',
    '    startMidRun: function(prefix, count) {',
    '      var committed = [];',
    '      var promise = (async function() {',
    '        for (var i = 1; i <= count; i += 1) {',
    '          var id = prefix + "-" + i;',
    '          await incrementOnce(id);',
    '          committed.push(id);',
    '        }',
    '      })();',
    '      midRun = { committed: committed, promise: promise };',
    '    },',
    '    midRunCommitted: function() { return midRun ? midRun.committed.slice() : []; },',
    '    finishMidRun: async function() { await midRun.promise; return midRun.committed.slice(); },',
    '    violations: function() { return window.__cspViolations.slice(); },',
    '    dispose: async function() { if (unsub) unsub(); await session.dispose(); },',
    '  };',
    '})();',
    '</script>',
    '</body></html>',
  ].join('\n');
}

function buildOpaqueSrcdocHtml(scriptTags: string): string {
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8"><title>Opaque Frame</title></head><body>',
    scriptTags,
    '<script>',
    '(async function() {',
    '  try {',
    '    var L = window.Pyric.leader;',
    '    var session = L.connect({ name: "csp-scenario", clientId: "opaque-1" });',
    '    await session.ready;',
    '    await L.firestore.setDoc(L.firestore.doc(session.db, "items/local"), { ok: true });',
    '    var snap = await L.firestore.getDoc(L.firestore.doc(session.db, "items/local"));',
    '    var shared = await L.firestore.getDoc(L.firestore.doc(session.db, "items/counter"));',
    '    var report = {',
    '      ok: true, origin: String(location.origin), mode: session.mode, role: session.role,',
    '      fallbackReason: session.fallbackReason, hasLocalSandbox: session.localSandbox !== null,',
    '      localOk: snap.exists() && snap.data().ok === true, isolated: !shared.exists(),',
    '    };',
    '    await session.dispose();',
    '    parent.postMessage({ __opaqueReport: report }, "*");',
    '  } catch (err) {',
    '    parent.postMessage({ __opaqueReport: { ok: false, error: String(err) } }, "*");',
    '  }',
    '})();',
    '</script>',
    '</body></html>',
  ].join('\n');
}

function startServer(parentHtml: string, frameHtml: string): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0];
    if (pathname === '/favicon.ico') {
      res.writeHead(204).end();
      return;
    }
    if (pathname === PROBE_PATH) {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end('self.postMessage("should-be-blocked");');
      return;
    }
    if (pathname === '/frame.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': FRAME_CSP });
      res.end(frameHtml);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': PARENT_CSP });
    res.end(parentHtml);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      resolve({ url: `http://127.0.0.1:${port}/`, server });
    });
  });
}

async function waitForReadyFrame(page: { frame: (name: string) => Frame | null }, name: string): Promise<Frame> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const frame = page.frame(name);
    if (frame !== null) {
      const ready = await frame
        .evaluate(async () => {
          const api = (window as { __api?: { ready: () => Promise<void> } }).__api;
          if (!api) return false;
          await api.ready();
          return true;
        })
        .catch(() => false);
      if (ready) return frame;
    }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for iframe '${name}'`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function isExpectedWorkerProbeViolation(v: CspViolation): boolean {
  return v.directive === 'worker-src' && v.blockedURI.includes(PROBE_PATH);
}

export default scenario(async (app) => {
  const scriptTags = await app.step('read the 4 packed IIFE bundles and verify size ceilings', () => {
    const pyricDir = join(app.dir, 'node_modules', 'pyric', 'dist', 'browser');
    const cliDir = join(app.dir, 'node_modules', '@pyric', 'cli', 'dist', 'browser');
    const files = [
      ...PYRIC_FILES.map((name) => ({ name, path: join(pyricDir, name) })),
      { name: LEADER_FILE, path: join(cliDir, LEADER_FILE) },
    ];
    let total = 0;
    const tags: string[] = [];
    for (const file of files) {
      const code = readFileSync(file.path, 'utf8');
      const bytes = Buffer.byteLength(code, 'utf8');
      assert.ok(bytes <= MAX_FILE_BYTES, `${file.name} is ${bytes} B (> ${MAX_FILE_BYTES} B)`);
      total += bytes;
      tags.push(`<script>${code}</script>`);
    }
    assert.ok(total <= MAX_TOTAL_BYTES, `4-file total is ${total} B (> ${MAX_TOTAL_BYTES} B)`);
    return tags.join('\n');
  });

  const { url, server } = await startServer(buildParentHtml(), buildFrameHtml(scriptTags));
  try {
    const page = await app.step('open parent with 3 same-origin iframes under worker-src none', async () => {
      const opened = await app.page(url);
      const resp = await fetch(`${url}frame.html?id=header-check`);
      assert.equal(resp.headers.get('content-security-policy'), FRAME_CSP);
      return opened;
    });

    const frames = new Map<string, Frame>();
    for (const id of ['frame-1', 'frame-2', 'frame-3']) {
      frames.set(id, await waitForReadyFrame(page, id));
    }

    const { leaderId, signedInId, anonId, initialTerm } = await app.step(
      'verify Worker/SharedWorker blocked by CSP and 1 leader + 2 followers elected',
      async () => {
        const probe = await frames.get('frame-1')!.evaluate(() => (window as any).__api.probeWorkers());
        assert.deepEqual(probe, { workerBlocked: true, sharedWorkerBlocked: true });

        const states: FrameState[] = await Promise.all(
          [...frames.values()].map((f) => f.evaluate(() => (window as any).__api.state())),
        );
        const leaders = states.filter((s) => s.role === 'leader');
        const followers = states.filter((s) => s.role === 'follower');
        assert.equal(leaders.length, 1, `expected 1 leader, got ${JSON.stringify(states)}`);
        assert.equal(followers.length, 2, `expected 2 followers, got ${JSON.stringify(states)}`);
        for (const s of states) {
          assert.equal(s.mode, 'leader-host');
          assert.equal(s.term, leaders[0]!.term);
          assert.equal(s.leaderId, leaders[0]!.leaderId);
        }
        return {
          leaderId: leaders[0]!.id,
          signedInId: followers[0]!.id,
          anonId: followers[1]!.id,
          initialTerm: leaders[0]!.term,
        };
      },
    );

    const leaderFrame = frames.get(leaderId)!;
    const signedInFrame = frames.get(signedInId)!;
    const anonFrame = frames.get(anonId)!;

    const uid = await app.step('deploy rules, seed data, sign in one follower, and attach listeners', async () => {
      const deployed = await leaderFrame.evaluate(
        ({ fs, db }) => (window as any).__api.setRules(fs, db),
        { fs: FIRESTORE_RULES, db: RTDB_RULES },
      );
      assert.deepEqual(deployed, { fsOk: true, dbOk: true });
      await leaderFrame.evaluate(() => (window as any).__api.setDoc('items/counter', { count: 0, applied: {} }));
      await leaderFrame.evaluate(() => (window as any).__api.setRtdb('items/state', 'before-failover'));

      const createdUid: string = await signedInFrame.evaluate(() =>
        (window as any).__api.signUp('alice@example.com', 'secret-pass-123'),
      );
      await signedInFrame.evaluate(
        (owner) => (window as any).__api.setDoc('private/before', { owner }),
        createdUid,
      );
      await signedInFrame.evaluate(() => (window as any).__api.watchCounter());
      await anonFrame.evaluate(() => (window as any).__api.watchCounter());
      return createdUid;
    });

    await app.step('run competing transactions across all 3 iframes to exact count 6', async () => {
      await page.evaluate(async () => {
        const ids = ['frame-1', 'frame-2', 'frame-3'];
        await Promise.all(
          ids.map((id) => {
            const el = document.getElementById(id) as HTMLIFrameElement;
            return (el.contentWindow as any).__api.incrementMany(`r1-${id}`, 2);
          }),
        );
      });
      for (const f of frames.values()) {
        const doc = await f.evaluate(() => (window as any).__api.getDoc('items/counter'));
        assert.equal(doc.count, 6);
        assert.equal(Object.keys(doc.applied).length, 6);
      }
    });

    const nextTerm = await app.step(
      'destroy leader iframe mid-run and verify failover, zero lost writes, listeners, rules, Auth, and RTDB',
      async () => {
        const leaderViolations: CspViolation[] = await leaderFrame.evaluate(() =>
          (window as any).__api.violations(),
        );
        assert.deepEqual(leaderViolations.filter((v) => !isExpectedWorkerProbeViolation(v)), []);

        // Start a mid-run batch on both followers, wait for at least 1 committed write,
        // then destroy the leader iframe while the remaining increments are in flight.
        await page.evaluate(
          ({ a, b }) => {
            ((document.getElementById(a) as HTMLIFrameElement).contentWindow as any).__api.startMidRun('r2-a', 2);
            ((document.getElementById(b) as HTMLIFrameElement).contentWindow as any).__api.startMidRun('r2-b', 2);
          },
          { a: signedInId, b: anonId },
        );
        await page.waitForFunction(
          ({ a, b }) => {
            const ca = ((document.getElementById(a) as HTMLIFrameElement).contentWindow as any).__api.midRunCommitted();
            const cb = ((document.getElementById(b) as HTMLIFrameElement).contentWindow as any).__api.midRunCommitted();
            return ca.length + cb.length >= 1;
          },
          { a: signedInId, b: anonId },
          { timeout: 15_000 },
        );
        const committedBeforeKill: string[] = await page.evaluate(
          ({ a, b, kill }) => {
            const ca = ((document.getElementById(a) as HTMLIFrameElement).contentWindow as any).__api.midRunCommitted();
            const cb = ((document.getElementById(b) as HTMLIFrameElement).contentWindow as any).__api.midRunCommitted();
            (window as any).__removeFrame(kill);
            return [...ca, ...cb];
          },
          { a: signedInId, b: anonId, kill: leaderId },
        );
        frames.delete(leaderId);

        for (const f of [signedInFrame, anonFrame]) {
          await f.waitForFunction(
            (prev) => {
              const s = (window as any).__api.state();
              return s.connection === 'attached' && s.term > prev;
            },
            initialTerm,
            { timeout: 15_000 },
          );
        }

        await Promise.all([
          signedInFrame.evaluate(() => (window as any).__api.finishMidRun()),
          anonFrame.evaluate(() => (window as any).__api.finishMidRun()),
        ]);

        const [stateA, stateB]: FrameState[] = await Promise.all([
          signedInFrame.evaluate(() => (window as any).__api.state()),
          anonFrame.evaluate(() => (window as any).__api.state()),
        ]);
        assert.deepEqual([stateA.role, stateB.role].sort(), ['follower', 'leader']);
        assert.equal(stateA.term, stateB.term);
        assert.ok(stateA.term > initialTerm);

        const counter = await anonFrame.evaluate(() => (window as any).__api.getDoc('items/counter'));
        assert.equal(counter.count, 10);
        for (const opId of committedBeforeKill) {
          assert.equal(counter.applied[opId], true, `lost committed write ${opId}`);
        }
        assert.equal(await anonFrame.evaluate(() => (window as any).__api.getRtdb('items/state')), 'before-failover');

        // Rules still deny unauthenticated writes; signed-in follower's session is restored.
        assert.equal(
          await anonFrame.evaluate(() => (window as any).__api.trySetDoc('private/denied', { bad: true })),
          'permission-denied',
        );
        assert.equal(
          await anonFrame.evaluate(() => (window as any).__api.trySetRtdb('users/other/v', 'bad')),
          'PERMISSION_DENIED',
        );
        assert.equal(await signedInFrame.evaluate(() => (window as any).__api.currentUid()), uid);
        assert.equal(
          await signedInFrame.evaluate(
            (owner) => (window as any).__api.trySetDoc('private/after', { owner }),
            uid,
          ),
          'ok',
        );
        assert.equal(
          await signedInFrame.evaluate(
            (owner) => (window as any).__api.trySetRtdb(`users/${owner}/v`, 'ok'),
            uid,
          ),
          'ok',
        );
        return stateA.term;
      },
    );

    await app.step('mount replacement 3rd iframe and run another competing transaction round to 13', async () => {
      await page.evaluate(() => (window as any).__mountFrame('frame-4'));
      const frame4 = await waitForReadyFrame(page, 'frame-4');
      frames.set('frame-4', frame4);
      const state4: FrameState = await frame4.evaluate(() => (window as any).__api.state());
      assert.equal(state4.role, 'follower');
      assert.equal(state4.term, nextTerm);

      const activeIds = [signedInId, anonId, 'frame-4'];
      await page.evaluate(async (ids) => {
        await Promise.all(
          ids.map((id) => {
            const el = document.getElementById(id) as HTMLIFrameElement;
            return (el.contentWindow as any).__api.incrementMany(`r3-${id}`, 1);
          }),
        );
      }, activeIds);

      for (const f of [signedInFrame, anonFrame, frame4]) {
        const doc = await f.evaluate(() => (window as any).__api.getDoc('items/counter'));
        assert.equal(doc.count, 13);
      }
      // Pre-failover onSnapshot listeners received the post-failover count 13.
      for (const f of [signedInFrame, anonFrame]) {
        await f.waitForFunction(
          () => (window as any).__api.snapshots().includes(13),
          undefined,
          { timeout: 10_000 },
        );
      }
    });

    await app.step('opaque-origin sandboxed srcdoc iframe falls back cleanly to in-page mode', async () => {
      const srcdoc = buildOpaqueSrcdocHtml(scriptTags);
      const report = await page.evaluate(
        (html) =>
          new Promise<Record<string, unknown>>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Timed out waiting for srcdoc report')), 15_000);
            const onMsg = (ev: MessageEvent) => {
              if (ev.data && typeof ev.data === 'object' && '__opaqueReport' in ev.data) {
                clearTimeout(timer);
                window.removeEventListener('message', onMsg);
                el.remove();
                resolve(ev.data.__opaqueReport);
              }
            };
            window.addEventListener('message', onMsg);
            const el = document.createElement('iframe');
            el.setAttribute('sandbox', 'allow-scripts');
            el.srcdoc = html;
            document.body.appendChild(el);
          }),
        srcdoc,
      );
      assert.equal(report.ok, true, `srcdoc failed: ${JSON.stringify(report)}`);
      assert.equal(report.origin, 'null');
      assert.equal(report.mode, 'in-page');
      assert.equal(report.role, 'in-page');
      assert.equal(report.hasLocalSandbox, true);
      assert.equal(report.localOk, true);
      assert.equal(report.isolated, true);
      assert.ok(typeof report.fallbackReason === 'string' && report.fallbackReason.length > 0);
    });

    await app.step('verify zero unexpected CSP violations, page errors, or console errors', async () => {
      const parentViolations: CspViolation[] = await page.evaluate(() => (window as any).__cspViolations);
      assert.deepEqual(parentViolations, []);
      for (const f of frames.values()) {
        const violations: CspViolation[] = await f.evaluate(() => (window as any).__api.violations());
        assert.deepEqual(violations.filter((v) => !isExpectedWorkerProbeViolation(v)), []);
      }
      for (const f of [...frames.values()].reverse()) {
        await f.evaluate(() => (window as any).__api.dispose());
      }
      const unexpectedErrors = app.browserLog.filter(
        (line) =>
          /\[page \d+ error\]|\[page \d+ console\.error\]/.test(line) &&
          !line.includes(PROBE_PATH),
      );
      assert.deepEqual(unexpectedErrors, [], `Unexpected browser errors:\n${unexpectedErrors.join('\n')}`);
    });
  } finally {
    server.close();
  }
});
