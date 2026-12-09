import { deleteApp as deleteAdminApp, initializeApp as initAdminApp } from 'firebase-admin/app';
import { getDatabase as getAdminDatabase } from 'firebase-admin/database';
import { deleteApp as deleteClientApp, initializeApp as initClientApp } from 'firebase/app';
import { get as clientGet, getDatabase as getClientDatabase, ref as clientRef, set as clientSet } from 'firebase/database';

const adminApp = initAdminApp({
  projectId: 'demo-app',
  databaseURL: 'https://demo-app-default-rtdb.firebaseio.com',
});
const adminDb = getAdminDatabase(adminApp);

const clientApp = initClientApp({
  apiKey: 'demo',
  appId: 'demo',
  projectId: 'demo-app',
  databaseURL: 'https://demo-app-default-rtdb.firebaseio.com',
});
const clientDb = getClientDatabase(clientApp);

const pathProto = (await adminDb.ref('path/__proto__').get()).val();
const patchProto = (await adminDb.ref('patch/__proto__').get()).val();
const ctorVal = (await adminDb.ref('ctor/constructor').get()).val();
const prototypeVal = (await adminDb.ref('proto/prototype').get()).val();

// Client SDK under `node --import @pyric/cli/register`: rules deny string, allow number
let clientDenyCode = null;
try {
  await clientSet(clientRef(clientDb, 'path/__proto__'), 'bad');
} catch (error) {
  clientDenyCode = error?.code ?? null;
}
await clientSet(clientRef(clientDb, 'path/__proto__'), 21);
const clientPathRead = (await clientGet(clientRef(clientDb, 'path/__proto__'))).val();

await adminDb.ref('items/fromServer').update(
  JSON.parse('{"__proto__":11,"constructor":12,"prototype":13}'),
);
await adminDb.ref('items').update({
  a: JSON.parse('{"x":1,"__proto__":99}'),
});

const result = {
  pathProto,
  patchProto,
  ctorVal,
  prototypeVal,
  clientDenyCode,
  clientPathRead,
  prototypeClean: !Object.hasOwn(Object.prototype, 'x') && !Object.hasOwn(Object.prototype, 'polluted'),
};
console.log(`RESULT ${JSON.stringify(result)}`);
await deleteClientApp(clientApp);
await deleteAdminApp(adminApp);
process.exit(0);
