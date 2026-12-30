import { describe, expect, test } from 'bun:test';
import { getCrashlytics, log } from '../../src/crashlytics/index.js';
import { getCrashlyticsBroker } from '../../src/crashlytics/internal.js';
import { captureCheckpoint, restoreCheckpoint } from '../../src/sandbox/checkpoints/index.js';
import {
  captureFullState,
  diff,
  discard,
  fork,
  initializeSandbox,
  promote,
} from '../../src/sandbox/index.js';

describe('CrashlyticsBroker own prototype-named keys', () => {
  test('preserves and deletes __proto__, constructor, and toString across options, checkpoints, and branches', async () => {
    const target = initializeSandbox();
    try {
      const appId = 'items-app';
      const broker = getCrashlyticsBroker(target);
      const keys = { ['__proto__']: 'proto-v', constructor: 'ctor-v', toString: 'str-v' };
      broker.setCustomKeys(appId, keys);
      broker.recordError({ appId, message: 'boom', attributes: keys, sdkPlatform: 'flutter' });

      const opts = { customAttributes: { ['__proto__']: 'web-proto' } };
      const webHandle = getCrashlytics(target, opts);
      expect(getCrashlytics(target, { customAttributes: { ['__proto__']: 'web-proto' } })).toBe(
        webHandle,
      );
      log(webHandle, 'step', { ['__proto__']: 'log-proto' });
      log(webHandle, 'arr-step', { ['__proto__']: ['a', 'b'] });
      const webLogs = broker.getState('default').logs;
      expect(Object.hasOwn(webLogs[0]?.attributes ?? {}, '__proto__')).toBe(true);
      expect(webLogs[0]?.attributes?.['__proto__']).toBe('log-proto');
      expect(Object.hasOwn(webLogs[1]?.attributes ?? {}, '__proto__')).toBe(true);
      expect(webLogs[1]?.attributes?.['__proto__']).toBe('["a","b"]');

      const cp = await captureCheckpoint(target);
      broker.setCustomKeys(appId, { ['__proto__']: null, constructor: null, toString: null });
      const cleared = broker.getState(appId);
      expect(Object.keys(cleared.customKeys)).toEqual([]);
      expect(Object.getPrototypeOf(cleared.customKeys)).toBe(Object.prototype);

      await restoreCheckpoint(target, cp);
      const restored = broker.getState(appId);
      expect(Object.getPrototypeOf(restored.customKeys)).toBe(Object.prototype);
      expect(Object.hasOwn(restored.customKeys, '__proto__')).toBe(true);
      expect(restored.customKeys['__proto__']).toBe('proto-v');
      expect(Object.hasOwn(restored.reports[0]?.attributes ?? {}, '__proto__')).toBe(true);
      expect(restored.reports[0]?.attributes['__proto__']).toBe('proto-v');

      const base = await captureFullState(target);
      const branch = await fork(base);
      const branchBroker = getCrashlyticsBroker(branch.sandbox);
      branchBroker.setCustomKeys(appId, { ['__proto__']: 'proto-v2', toString: null });
      branchBroker.setCustomKeys('docs-app', { ['__proto__']: 'added-proto', toString: 'added-str' });

      const divergences = (await diff(branch, base)).filter((d) => d.service === 'crashlytics');
      const toStringDel = divergences.find(
        (d) => d.path === `apps/${appId}` && d.field === 'customKeys.toString',
      );
      expect(toStringDel?.before).toBe('str-v');
      expect(toStringDel?.after).toBeUndefined();
      const protoAdd = divergences.find(
        (d) => d.path === 'apps/docs-app' && d.field === 'customKeys.__proto__',
      );
      expect(protoAdd?.before).toBeUndefined();
      expect(protoAdd?.after).toBe('added-proto');

      await promote(branch, target);
      discard(branch);

      const promoted = broker.getState(appId).customKeys;
      expect(Object.getPrototypeOf(promoted)).toBe(Object.prototype);
      expect(Object.hasOwn(promoted, '__proto__')).toBe(true);
      expect(promoted['__proto__']).toBe('proto-v2');
      expect(Object.hasOwn(promoted, 'toString')).toBe(false);
      expect(Object.getOwnPropertyDescriptor(promoted, 'constructor')?.value).toBe('ctor-v');

      const promotedDocs = broker.getState('docs-app').customKeys;
      expect(Object.hasOwn(promotedDocs, '__proto__')).toBe(true);
      expect(promotedDocs['__proto__']).toBe('added-proto');
      expect(Object.getOwnPropertyDescriptor(promotedDocs, 'toString')?.value).toBe('added-str');

      const base2 = await captureFullState(target);
      const branch2 = await fork(base2);
      getCrashlyticsBroker(branch2.sandbox).setCustomKeys(appId, { ['__proto__']: null });
      await promote(branch2, target);
      discard(branch2);
      expect(Object.hasOwn(broker.getState(appId).customKeys, '__proto__')).toBe(false);
      expect(Object.getPrototypeOf(broker.getState(appId).customKeys)).toBe(Object.prototype);
    } finally {
      target.dispose();
    }
  });
});
