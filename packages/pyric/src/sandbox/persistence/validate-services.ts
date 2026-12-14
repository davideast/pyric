import { z } from 'zod';
import { rtdbRulesSourceRejection } from '../../rules/internal/rtdb.js';
import { seedUserSchema } from '../internal/state-schemas.js';
import { hasAiSnapshotData, isAiSnapshot } from '../../ai/persistence.js';
import { isConsumedAppCheckSnapshot } from '../internal/app-check-token.js';
import { hasCrashlyticsSnapshotData, isCrashlyticsSnapshot } from '../../crashlytics/persistence.js';
import { hasFunctionsSnapshotData, isFunctionsSnapshot } from '../../functions/persistence.js';
import { isMessagingSnapshot } from '../../messaging/broker/persistence.js';

const authState = z.object({ users: z.array(seedUserSchema), providers: z.record(z.string(), z.boolean()) });
const databaseState = z.object({
  '.pyricRtdbPersistence': z.literal(1),
  data: z.unknown().refine(value => value !== undefined, 'Required'),
  priorities: z.record(z.string(), z.union([z.string(), z.number().finite()])),
  rules: z.object({ rules: z.record(z.string(), z.unknown()) }).optional(),
  instances: z.record(z.string(), z.unknown()).optional(),
});

export class UnsupportedPersistedServiceError extends Error {}

/** Hosted strict restore and explicit salvage use the same service validators. */
export function validatePersistedService(name: string, value: unknown): void {
  const isAuth = name === 'auth';
  if (isAuth) {
    authState.parse(value);
    return;
  }
  const isDatabase = name === 'rtdb';
  if (isDatabase) {
    const parsed = databaseState.parse(value);
    if (parsed.rules !== undefined) {
      const rejection = rtdbRulesSourceRejection(parsed.rules);
      if (rejection !== null) {
        throw new Error(`Invalid persisted Realtime Database rules: ${rejection.message}`);
      }
    }
    for (const [instanceName, instance] of Object.entries(parsed.instances ?? {})) {
      const parsedInstance = databaseState.parse(instance);
      if (parsedInstance.rules !== undefined) {
        const rejection = rtdbRulesSourceRejection(parsedInstance.rules);
        if (rejection !== null) {
          throw new Error(`Invalid persisted Realtime Database rules for '${instanceName}': ${rejection.message}`);
        }
      }
    }
    return;
  }
  const isMessaging = name === 'messaging';
  if (isMessaging) {
    const valid = isMessagingSnapshot(value);
    const invalidSnapshot = !valid;
    if (invalidSnapshot) throw new Error('Invalid persisted Messaging state.');
    return;
  }
  const isCrashlytics = name === 'crashlytics';
  if (isCrashlytics) {
    const valid = isCrashlyticsSnapshot(value);
    const invalidSnapshot = !valid;
    if (invalidSnapshot) throw new Error('Invalid persisted Crashlytics state.');
    return;
  }
  const isAppCheck = name === 'app-check';
  if (isAppCheck) {
    const valid = isConsumedAppCheckSnapshot(value);
    const invalidSnapshot = !valid;
    if (invalidSnapshot) throw new Error('Invalid persisted App Check state.');
    return;
  }
  const isAi = name === 'ai';
  if (isAi) {
    if (!isAiSnapshot(value)) throw new Error('Invalid persisted AI Logic state.');
    return;
  }
  const isFunctions = name === 'functions';
  if (isFunctions) {
    if (!isFunctionsSnapshot(value)) throw new Error('Invalid persisted Cloud Functions state.');
    return;
  }
  const noDurableState = name === 'storage' || name.startsWith('auth-session:');
  if (noDurableState) {
    const invalid = value !== null;
    if (invalid) throw new Error(`Unexpected persisted data for '${name}'.`);
    return;
  }
  throw new UnsupportedPersistedServiceError(`Unsupported persisted service '${name}'.`);
}

/** Empty service envelopes are not evidence that salvage recovered user state. */
export function persistedServiceHasData(name: string, value: unknown): boolean {
  const isAuth = name === 'auth';
  if (isAuth) {
    const auth = authState.parse(value);
    return auth.users.length > 0 || Object.keys(auth.providers).length > 0;
  }
  const isDatabase = name === 'rtdb';
  if (isDatabase) {
    const database = databaseState.parse(value);
    const hasData = containsDatabaseData(database.data);
    const hasRules = database.rules !== undefined;
    const hasInstanceData = Object.values(database.instances ?? {}).some(instance => persistedServiceHasData('rtdb', instance));
    return hasData || hasRules || hasInstanceData;
  }
  const isMessaging = name === 'messaging' && isMessagingSnapshot(value);
  if (isMessaging) return value.tokens.length > 0 || value.topics.length > 0;
  const isCrashlytics = name === 'crashlytics' && isCrashlyticsSnapshot(value);
  if (isCrashlytics) return hasCrashlyticsSnapshotData(value);
  const isAppCheck = name === 'app-check' && isConsumedAppCheckSnapshot(value);
  if (isAppCheck) return value.consumedTokens.length > 0 || (value.tokens?.length ?? 0) > 0;
  const isAi = name === 'ai' && isAiSnapshot(value);
  if (isAi) return hasAiSnapshotData(value);
  const isFunctions = name === 'functions' && isFunctionsSnapshot(value);
  if (isFunctions) return hasFunctionsSnapshotData(value);
  return false;
}

function containsDatabaseData(value: unknown): boolean {
  const isNull = value === null;
  if (isNull) return false;
  const isObject = typeof value === 'object';
  if (isObject) return Object.values(value).some(containsDatabaseData);
  return true;
}
