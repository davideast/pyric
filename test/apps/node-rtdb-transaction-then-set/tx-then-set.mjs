// Runs under `node --import @pyric/cli/register` against the Node host (#1373).
// Verifies RT-15, RT-16, and RP-4 over the real hosted WebSocket client:
// - warm client holding an onValue listener runs runTransaction then set(100)
//   and keeps 100 (does not rerun the transaction to 101),
// - cold client's speculative-null runTransaction overtaken by set(100) rejects
//   with codeless Error('set') while set(100) lands,
// - cold client's abort-if-missing transaction sees null first, aborts cleanly,
//   and leaves the seeded value untouched,
// - transaction update returning NaN throws synchronously and leaves stored
//   data unchanged.
import { initializeApp as initializeClient, deleteApp } from "firebase/app";
import { getDatabase, ref, get, set, onValue, runTransaction } from "firebase/database";
import { initializeApp as initializeAdmin } from "firebase-admin/app";
import { getDatabase as getAdminDatabase } from "firebase-admin/database";

const config = {
  projectId: "demo-app",
  databaseURL: "https://demo-app-default-rtdb.firebaseio.com",
};
const admin = getAdminDatabase(initializeAdmin(config));

const apps = [];
function openClient(name) {
  const app = initializeClient({ apiKey: "demo", appId: "demo", ...config }, name);
  apps.push(app);
  return getDatabase(app);
}

// Seed all paths via firebase-admin before any client reads them.
await admin.ref("warm/n").set(1);
await admin.ref("cold/n").set(1);
await admin.ref("abort/n").set(1);
await admin.ref("invalid/n").set(10);

// 1. Warm client with active onValue listener: runTransaction then set(100).
{
  const db = openClient("warm");
  const target = ref(db, "warm/n");
  let firstListenerValue = null;
  const unsub = await new Promise((resolve) => {
    let stop = () => {};
    stop = onValue(target, (snap) => {
      if (firstListenerValue === null) {
        firstListenerValue = snap.val();
        resolve(stop);
      }
    });
  });

  const args = [];
  let tx = null;
  const txPromise = runTransaction(target, (current) => {
    args.push(current);
    return (current ?? 0) + 1;
  }).then(
    (result) => {
      tx = { committed: result.committed, val: result.snapshot.val() };
    },
    (error) => {
      tx = { error: error?.message ?? String(error), code: error?.code ?? null };
    },
  );
  const setStatus = await set(target, 100).then(
    () => "ok",
    (error) => `err ${error?.message ?? error}`,
  );
  await txPromise;
  unsub();

  const clientFinal = (await get(target)).val();
  const adminFinal = (await admin.ref("warm/n").get()).val();
  console.log(
    `warm ${JSON.stringify({ firstListenerValue, args, tx, set: setStatus, clientFinal, adminFinal })}`,
  );
}

// 2. Cold client: speculative-null runTransaction overtaken by set(100).
{
  const db = openClient("cold");
  const target = ref(db, "cold/n");
  const args = [];
  let tx = null;
  const txPromise = runTransaction(target, (current) => {
    args.push(current);
    return (current ?? 0) + 1;
  }).then(
    (result) => {
      tx = { committed: result.committed, val: result.snapshot.val() };
    },
    (error) => {
      tx = { error: error?.message ?? String(error), code: error?.code ?? null };
    },
  );
  const setStatus = await set(target, 100).then(
    () => "ok",
    (error) => `err ${error?.message ?? error}`,
  );
  await txPromise;

  const adminFinal = (await admin.ref("cold/n").get()).val();
  console.log(`cold ${JSON.stringify({ args, tx, set: setStatus, adminFinal })}`);
}

// 3. Cold client abort-if-missing: receives null first and aborts without writing.
{
  const db = openClient("abort");
  const target = ref(db, "abort/n");
  const args = [];
  let tx = null;
  try {
    const result = await runTransaction(target, (current) => {
      args.push(current);
      return current === null ? undefined : current + 1;
    });
    tx = { committed: result.committed, val: result.snapshot.val() };
  } catch (error) {
    tx = { error: error?.message ?? String(error), code: error?.code ?? null };
  }
  const adminFinal = (await admin.ref("abort/n").get()).val();
  console.log(`abort ${JSON.stringify({ args, tx, adminFinal })}`);
}

// 4. Invalid transaction return value: throws synchronously and leaves stored data intact.
{
  const db = openClient("invalid");
  const target = ref(db, "invalid/n");
  await get(target);
  let threw = false;
  let message = null;
  try {
    const maybePromise = runTransaction(target, () => NaN);
    await maybePromise.catch((error) => {
      message = `rejected: ${error?.message ?? error}`;
    });
  } catch (error) {
    threw = true;
    message = String(error?.message ?? error);
  }
  const adminFinal = (await admin.ref("invalid/n").get()).val();
  console.log(`invalid ${JSON.stringify({ threw, message, adminFinal })}`);
}

for (const app of apps) {
  await deleteApp(app);
}
process.exit(0);
