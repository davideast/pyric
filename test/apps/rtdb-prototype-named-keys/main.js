import { initializeApp } from 'firebase/app';
import { get, getDatabase, onChildChanged, ref, set, update } from 'firebase/database';

const app = initializeApp({
  apiKey: 'demo',
  appId: 'demo',
  projectId: 'demo-app',
  databaseURL: 'https://demo-app-default-rtdb.firebaseio.com',
});
const db = getDatabase(app);

const childChangedEvents = [];
onChildChanged(ref(db, 'items'), (snap) => {
  const val = snap.val();
  childChangedEvents.push({
    key: snap.key,
    hasProto: val !== null && typeof val === 'object' && Object.hasOwn(val, '__proto__'),
    protoVal: val !== null && typeof val === 'object'
      ? Object.getOwnPropertyDescriptor(val, '__proto__')?.value ?? null
      : null,
    x: val !== null && typeof val === 'object' ? val.x ?? null : null,
  });
});

async function attempt(fn) {
  try {
    await fn();
    return { allowed: true };
  } catch (error) {
    return { allowed: false, code: error?.code ?? null, message: error?.message ?? String(error) };
  }
}

window.repro = {
  runPageChecks: async () => {
    const pathDeny = await attempt(() => set(ref(db, 'path/__proto__'), 'x'));
    const pathAllow = await attempt(() => set(ref(db, 'path/__proto__'), 1));
    const pathRead = (await get(ref(db, 'path/__proto__'))).val();
    const pathObj = (await get(ref(db, 'path'))).val();

    const valueAllow = await attempt(() => set(ref(db, 'value'), JSON.parse('{"__proto__":"x"}')));
    const valueRead = (await get(ref(db, 'value'))).val();

    const patchDeny = await attempt(() => update(ref(db, 'patch'), JSON.parse('{"__proto__":"x"}')));
    const patchAllow = await attempt(() => update(ref(db, 'patch'), JSON.parse('{"__proto__":2}')));
    const patchRead = (await get(ref(db, 'patch/__proto__'))).val();

    const ctorDeny = await attempt(() => set(ref(db, 'ctor/constructor'), 'x'));
    const ctorAllow = await attempt(() => set(ref(db, 'ctor/constructor'), 3));
    const ctorRead = (await get(ref(db, 'ctor/constructor'))).val();

    const protoDeny = await attempt(() => set(ref(db, 'proto/prototype'), 'x'));
    const protoAllow = await attempt(() => set(ref(db, 'proto/prototype'), 4));
    const protoRead = (await get(ref(db, 'proto/prototype'))).val();

    await set(ref(db, 'items/a'), { x: 1 });
    await update(ref(db, 'items'), { a: JSON.parse('{"x":1,"__proto__":5}') });
    await new Promise((resolve) => setTimeout(resolve, 100));

    return {
      pathDeny,
      pathAllow,
      pathRead,
      pathHasOwnProto: Object.hasOwn(pathObj, '__proto__'),
      pathProtoVal: Object.getOwnPropertyDescriptor(pathObj, '__proto__')?.value ?? null,
      valueAllow,
      valueRead,
      patchDeny,
      patchAllow,
      patchRead,
      ctorDeny,
      ctorAllow,
      ctorRead,
      protoDeny,
      protoAllow,
      protoRead,
      prototypeClean: !Object.hasOwn(Object.prototype, 'x') && !Object.hasOwn(Object.prototype, 'polluted'),
    };
  },
  getChildChangedEvents: () => childChangedEvents,
  readServerKeys: async () => {
    const snap = await get(ref(db, 'items/fromServer'));
    const val = snap.val();
    return {
      exists: snap.exists(),
      hasOwnProto: val !== null && typeof val === 'object' && Object.hasOwn(val, '__proto__'),
      protoVal: val !== null && typeof val === 'object'
        ? Object.getOwnPropertyDescriptor(val, '__proto__')?.value ?? null
        : null,
      ctorVal: (await get(ref(db, 'items/fromServer/constructor'))).val(),
      prototypeVal: (await get(ref(db, 'items/fromServer/prototype'))).val(),
      prototypeClean: !Object.hasOwn(Object.prototype, 'x') && !Object.hasOwn(Object.prototype, 'polluted'),
    };
  },
};
