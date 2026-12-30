import { FirebaseError } from 'pyric/app';
import type { OpMessage } from '../protocol.js';
import { DELIVERY_STAGES } from 'pyric/messaging/internal';
import { requireDocumentData } from 'pyric/firestore/internal/value-codec';
import {
  assertAggregateFieldPath,
  assertNoTopLevelSetOptions,
  assertSetOptions,
  requireFirestorePath,
  requireSingleUpdateForm,
  requireUpdateFields,
} from '../protocol/firestore-validation.js';
import { assertQueryStructure } from '../host/query-structure.js';
import { isAcceptedIdentityProviderId } from '../host/auth-session-seeder.js';
import { isMessageRecord, requireShape, requireRecord, requireString, requireOptionalString,
  requireOptionalBoolean, requireOptionalRecord, requireNumber, requireOptionalNumber } from './fields.js';
import { assertAiArguments } from './ai-arguments.js';
import { assertAuthBlockingRespondArguments } from './auth-blocking.js';
import { assertAuthPhoneArguments } from './auth-phone.js';
import { assertAuthMfaArguments } from './auth-mfa.js';
import { assertAppCheckArguments } from './app-check.js';
import { assertCrashlyticsArguments } from './crashlytics.js';
import { assertRtdbQuery } from './rtdb-query.js';
import { assertFirestoreOpDatabaseId } from './database-id.js';
import { updateValuesShapeError } from '../client/rtdb-value-validation.js';
export { assertAiArguments } from './ai-arguments.js';
export { isMessageRecord } from './fields.js';

function assertRequiredPath(message: Record<string, unknown>): void {
  switch (message.method) {
    case 'getDoc': case 'setDoc': case 'updateDoc': case 'deleteDoc':
    case 'admin.getDocument': case 'admin.listDocuments': case 'admin.setDocument': case 'admin.deleteDocument':
      requireFirestorePath(message.path);
      return;
    case 'rtdb.get': case 'rtdb.set': case 'rtdb.setPriority': case 'rtdb.setWithPriority':
    case 'rtdb.update': case 'rtdb.remove': case 'rtdb.push': case 'rtdb.transactionCommit':
    case 'rtdb.onDisconnectSet': case 'rtdb.onDisconnectUpdate': case 'rtdb.onDisconnectRemove': case 'rtdb.onDisconnectCancel':
    case 'storage.list': case 'storage.listAll': case 'storage.getMetadata': case 'storage.getBlob': case 'storage.getDownloadURL': case 'storage.setMetadata': case 'storage.updateMetadata':
    case 'storage.getBytes': case 'storage.deleteObject': case 'storage.putBytes':
    case 'storage.beginUpload': case 'storage.copyObject': case 'storage.createUploadSession':
      requireString(message.path, 'path');
      return;
  }
}

/** The `ResolvedIdentity` the picker hands over and a served test stages. */
function requireResolvedIdentity(identity: unknown): void {
  requireRecord(identity, 'identity');
  requireString(identity.uid, 'identity.uid');
  const hasNonEmptyUid = typeof identity.uid === 'string' && identity.uid.trim().length > 0;
  requireShape(hasNonEmptyUid, 'identity.uid');
  requireString(identity.providerId, 'identity.providerId');
  const hasAcceptedProvider =
    typeof identity.providerId === 'string' && isAcceptedIdentityProviderId(identity.providerId);
  requireShape(hasAcceptedProvider, 'identity.providerId');
  for (const field of ['email', 'displayName', 'photoURL']) {
    const value = identity[field];
    const isNullableString = value === undefined || value === null || typeof value === 'string';
    requireShape(isNullableString, `identity.${field}`);
  }
  requireOptionalRecord(identity.customClaims, 'identity.customClaims');
  requireOptionalBoolean(identity.emailVerified, 'identity.emailVerified');
}

function assertSharedAuthFields(message: Record<string, unknown>): void {
  const method = message.method;
  const isAuthMethod = typeof method === 'string' && method.startsWith('auth.');
  const isOtherService = !isAuthMethod;
  if (isOtherService) return;
  const tenant = message.tenantId;
  const hasValidTenant = tenant === undefined || tenant === null || typeof tenant === 'string';
  requireShape(hasValidTenant, 'tenantId');
  requireOptionalBoolean(message.forceRefresh, 'forceRefresh');
  requireOptionalString(message.sessionKey, 'sessionKey');
}

/** The RTDB ops and the database rules ops name their instance with an optional string; connection-scoped RTDB ops also carry an optional connectionId. */
function assertDatabaseInstance(message: Record<string, unknown>): void {
  const method = message.method;
  const namesInstance = typeof method === 'string' && (
    method.startsWith('rtdb.')
    || method === 'setDatabaseRules' || method === 'getActiveRules' || method === 'getRulesStatus'
  );
  if (namesInstance) requireOptionalString(message.instance, 'instance');
  const namesConnection = method === 'rtdb.onDisconnectSet'
    || method === 'rtdb.onDisconnectUpdate'
    || method === 'rtdb.onDisconnectRemove'
    || method === 'rtdb.onDisconnectCancel'
    || method === 'rtdb.goOffline'
    || method === 'rtdb.goOnline';
  if (namesConnection) requireOptionalString(message.connectionId, 'connectionId');
  if (method === 'rtdb.goOffline') requireOptionalBoolean(message.sever, 'sever');
}

/** Storage ops name their bucket, and the caller's name for the default bucket, with optional strings. */
function assertStorageBucket(message: Record<string, unknown>): void {
  const method = message.method;
  const isStorageMethod = typeof method === 'string' && method.startsWith('storage.');
  if (!isStorageMethod) return;
  requireOptionalString(message.bucket, 'bucket');
  requireOptionalString(message.defaultBucket, 'defaultBucket');
}

/** A metadata change from the admin plane: settable strings or null, custom keys set or removed, and the download tokens. */
function assertMetadataPatch(patch: unknown): void {
  requireRecord(patch, 'patch');
  const { settable, customMetadata, downloadTokens } = patch;
  requireOptionalRecord(settable, 'patch.settable');
  requireShape(settable === undefined || Object.values(settable as object).every(value => value === null || typeof value === 'string'), 'patch.settable');
  requireOptionalRecord(customMetadata, 'patch.customMetadata');
  requireShape(customMetadata === undefined || Object.values(customMetadata as object).every(value => value === null || typeof value === 'string'), 'patch.customMetadata');
  requireShape(downloadTokens === undefined || downloadTokens === null || typeof downloadTokens === 'string', 'patch.downloadTokens');
}

/** Validate adapter-owned argument shapes; service validators retain value semantics. */
export function assertOperationArguments(message: Record<string, unknown>): void {
  requireOptionalString(message.clientSessionId, 'clientSessionId');
  requireOptionalBoolean(message.resumeSession, 'resumeSession');
  assertRequiredPath(message);
  assertSharedAuthFields(message);
  assertDatabaseInstance(message);
  assertFirestoreOpDatabaseId(message);
  assertStorageBucket(message);
  // Only the dispatch is typed; each payload field remains untrusted.
  // The default refuses methods outside the protocol at runtime.
  const method = message.method as OpMessage['method'];
  switch (method) {
    case 'addDoc':
      requireFirestorePath(message.collectionPath);
      requireDocumentData(message.data);
      return;
    case 'setDoc':
      requireDocumentData(message.data);
      assertNoTopLevelSetOptions(message);
      assertSetOptions(message.options);
      return;
    case 'updateDoc': {
      requireSingleUpdateForm(message);
      const hasFields = message.fields !== undefined;
      if (hasFields) {
        requireUpdateFields(message.fields);
        return;
      }
      requireDocumentData(message.data);
      return;
    }
    case 'admin.setDocument':
      requireDocumentData(message.data);
      return;
    case 'getActiveRules':
    case 'getRulesStatus': {
      const hasSupportedService = message.service === undefined || message.service === 'firestore' || message.service === 'database' || message.service === 'storage';
      requireShape(hasSupportedService, 'service');
      requireOptionalString(message.bucket, 'bucket');
      if (message.service === 'firestore' || message.service === 'database') requireShape(message.bucket === undefined, 'bucket');
      return;
    }
    case 'checkpoint':
    case 'restore':
    case 'deleteCheckpoint': {
      const hasName = typeof message.name === 'string';
      requireShape(hasName, 'name');
      return;
    }
    case 'admin.readState': {
      const depth = message.maxDepth;
      const hasValidDepth = depth === undefined || typeof depth === 'number' && Number.isFinite(depth);
      requireShape(hasValidDepth, 'maxDepth');
      return;
    }
    case 'rtdb.get': {
      assertRtdbQuery(message.query);
      const hasValidTransaction = message.transaction === undefined || message.transaction === true;
      requireShape(hasValidTransaction, 'transaction');
      const readsTransactionTarget = message.transaction === true;
      if (readsTransactionTarget) requireShape(message.query === undefined, 'query');
      return;
    }
    case 'rtdb.update':
    case 'rtdb.onDisconnectUpdate': {
      const hasValues = isMessageRecord(message.values);
      if (hasValues) return;
      // The served client refuses this first; the host keeps the SDK's text as its second line.
      const fnName = message.method === 'rtdb.update' ? 'update' : 'OnDisconnect.update';
      throw new FirebaseError('invalid-argument', updateValuesShapeError(fnName).message);
    }
    case 'rtdb.push': {
      const hasValidKey = message.key === undefined || typeof message.key === 'string';
      requireShape(hasValidKey, 'key');
      return;
    }
    case 'auth.setPersistence': {
      const hasSupportedMode = message.mode === 'LOCAL' || message.mode === 'SESSION' || message.mode === 'NONE';
      requireShape(hasSupportedMode, 'mode');
      return;
    }
    case 'auth.setTenantId': {
      const hasTenantId = message.tenantId === null || typeof message.tenantId === 'string';
      requireShape(hasTenantId, 'tenantId');
      return;
    }
    case 'auth.setProviderConfig': {
      requireString(message.providerId, 'providerId');
      const hasEnabledFlag = typeof message.enabled === 'boolean';
      requireShape(hasEnabledFlag, 'enabled');
      return;
    }
    case 'auth.setEmailEnumerationProtection': {
      const hasEnabledFlag = typeof message.enabled === 'boolean';
      requireShape(hasEnabledFlag, 'enabled');
      return;
    }
    case 'storage.setMetadata':
      assertMetadataPatch(message.patch);
      return;
    case 'storage.updateMetadata':
      assertMetadataPatch(message.patch);
      requireOptionalBoolean(message.replaceCustomMetadata, 'replaceCustomMetadata');
      return;
    case 'storage.copyObject': {
      requireString(message.destinationPath, 'destinationPath');
      requireOptionalString(message.destinationBucket, 'destinationBucket');
      requireOptionalString(message.destinationDefaultBucket, 'destinationDefaultBucket');
      const hasPatch = message.patch !== undefined;
      if (hasPatch) assertMetadataPatch(message.patch);
      return;
    }
    case 'storage.createUploadSession':
      requireOptionalRecord(message.metadata, 'metadata');
      requireOptionalString(message.contentType, 'contentType');
      requireOptionalString(message.downloadTokens, 'downloadTokens');
      requireOptionalString(message.origin, 'origin');
      requireOptionalNumber(message.expectedSize, 'expectedSize');
      return;
    case 'storage.putBytes':
      requireString(message.dataB64, 'dataB64');
      requireOptionalRecord(message.metadata, 'metadata');
      requireOptionalString(message.contentType, 'contentType');
      requireOptionalString(message.downloadTokens, 'downloadTokens');
      requireOptionalBoolean(message.rollback, 'rollback');
      return;
    case 'storage.beginUpload':
      requireNumber(message.size, 'size');
      requireOptionalRecord(message.metadata, 'metadata');
      requireOptionalString(message.contentType, 'contentType');
      requireOptionalString(message.downloadTokens, 'downloadTokens');
      return;
    case 'storage.putPart':
      requireString(message.uploadId, 'uploadId');
      requireNumber(message.partIndex, 'partIndex');
      requireString(message.dataB64, 'dataB64');
      return;
    case 'storage.finishUpload':
      requireString(message.uploadId, 'uploadId');
      requireOptionalBoolean(message.rollback, 'rollback');
      return;
    case 'storage.abortUpload':
      requireString(message.uploadId, 'uploadId');
      return;
    case 'storage.rollbackUpload':
      requireString(message.rollbackToken, 'rollbackToken');
      return;
    case 'storage.getBytes':
      requireOptionalNumber(message.offset, 'offset');
      requireOptionalNumber(message.length, 'length');
      requireOptionalString(message.expectedGeneration, 'expectedGeneration');
      return;
    case 'ai.generateContent':
    case 'ai.countTokens':
      assertAiArguments(message);
      return;
    case 'messaging.deliver': {
      requireOptionalString(message.recipientId, 'recipientId');
      const spec = message.spec;
      requireRecord(spec, 'spec');
      const visibility = spec.visibilityState;
      const hasValidVisibility = visibility === undefined || visibility === 'visible' || visibility === 'hidden';
      requireShape(hasValidVisibility, 'spec.visibilityState');
      const data = spec.data;
      const hasData = data !== undefined;
      if (hasData) {
        requireRecord(data, 'spec.data');
        const hasStringValues = Object.values(data).every(value => typeof value === 'string');
        requireShape(hasStringValues, 'spec.data');
      }
      const notification = spec.notification;
      const hasNotification = notification !== undefined;
      if (hasNotification) {
        requireRecord(notification, 'spec.notification');
        requireOptionalString(notification.title, 'spec.notification.title');
        requireOptionalString(notification.body, 'spec.notification.body');
        requireOptionalString(notification.image, 'spec.notification.image');
      }
      requireOptionalString(spec.from, 'spec.from');
      requireOptionalString(spec.messageId, 'spec.messageId');
      return;
    }
    case 'messaging.setVisibility': {
      requireOptionalString(message.recipientId, 'recipientId');
      const hasSupportedState = message.state === 'visible' || message.state === 'hidden';
      requireShape(hasSupportedState, 'state');
      return;
    }
    case 'presence.register': {
      requireString(message.clientId, 'clientId');
      requireString(message.route, 'route');
      const hasSupportedVisibility = message.visibility === 'visible' || message.visibility === 'hidden';
      requireShape(hasSupportedVisibility, 'visibility');
      return;
    }
    case 'getDocs':
    case 'count':
      assertQueryStructure(message.source);
      return;
    case 'aggregate': {
      assertQueryStructure(message.source);
      const spec = message.spec;
      requireRecord(spec, 'spec');
      for (const aggregate of Object.values(spec)) {
        requireRecord(aggregate, 'aggregate');
        const isCount = aggregate.kind === 'count';
        const isKnownKind = isCount || aggregate.kind === 'sum' || aggregate.kind === 'average';
        requireShape(isKnownKind, 'aggregate.kind');
        const needsField = !isCount;
        if (needsField) requireString(aggregate.field, 'aggregate.field');
        assertAggregateFieldPath(aggregate.path, isCount);
      }
      return;
    }
    case 'rtdb.transactionCommit': {
      const hasExpected = message.expected !== undefined;
      requireShape(hasExpected, 'expected');
      const hasValue = message.value !== undefined;
      requireShape(hasValue, 'value');
      return;
    }
    case 'rtdb.set':
    case 'rtdb.setWithPriority':
    case 'rtdb.onDisconnectSet': {
      const hasValue = message.value !== undefined;
      requireShape(hasValue, 'value');
      return;
    }
    case 'auth.updateProfile': {
      requireOptionalString(message.uid, 'uid');
      const displayName = message.displayName;
      const hasDisplayName = displayName === undefined || displayName === null || typeof displayName === 'string';
      requireShape(hasDisplayName, 'displayName');
      const photoURL = message.photoURL;
      const hasPhotoURL = photoURL === undefined || photoURL === null || typeof photoURL === 'string';
      requireShape(hasPhotoURL, 'photoURL');
      return;
    }
    case 'auth.linkWithCredential':
    case 'auth.reauthenticateWithCredential': {
      requireString(message.uid, 'uid');
      const credential = message.credential;
      requireRecord(credential, 'credential');
      requireString(credential.providerId, 'credential.providerId');
      requireString(credential.signInMethod, 'credential.signInMethod');
      const isEmailCredential = credential.providerId === 'password';
      if (isEmailCredential) {
        requireString(credential.email, 'credential.email');
        requireString(credential.password, 'credential.password');
      }
      return;
    }
    case 'auth.unlink':
      requireString(message.uid, 'uid');
      requireString(message.providerId, 'providerId');
      return;
    case 'auth.reauthenticateWithProvider': {
      requireString(message.uid, 'uid');
      const identity = message.identity;
      requireRecord(identity, 'identity');
      requireString(identity.uid, 'identity.uid');
      requireString(identity.providerId, 'identity.providerId');
      return;
    }
    case 'auth.sendPasswordResetEmail':
      requireString(message.email, 'email');
      requireOptionalRecord(message.settings, 'settings');
      return;
    case 'auth.takeMail': {
      const hasEmail = message.email !== undefined;
      if (hasEmail) requireString(message.email, 'email');
      return;
    }
    case 'auth.sendSignInLinkToEmail':
      requireString(message.email, 'email');
      requireRecord(message.settings, 'settings');
      return;
    case 'auth.sendSmsVerification':
    case 'auth.takeSms':
    case 'auth.verifyPhoneNumber':
    case 'auth.initializeRecaptchaConfig':
    case 'auth.setTestPhoneNumber':
    case 'auth.mockPhoneVerificationCode':
      assertAuthPhoneArguments(method, message);
      return;
    case 'auth.signInWithEmailLink':
      requireString(message.email, 'email');
      requireString(message.link, 'link');
      return;
    case 'auth.signInWithCustomToken':
      requireString(message.customToken, 'customToken');
      return;
    case 'auth.sendEmailVerification':
      requireString(message.uid, 'uid');
      requireOptionalRecord(message.settings, 'settings');
      return;
    case 'auth.verifyBeforeUpdateEmail':
      requireString(message.uid, 'uid');
      requireString(message.newEmail, 'newEmail');
      requireOptionalRecord(message.settings, 'settings');
      return;
    case 'auth.applyActionCode':
    case 'auth.checkActionCode':
    case 'auth.verifyPasswordResetCode':
      requireString(message.code, 'code');
      return;
    case 'auth.confirmPasswordReset':
      requireString(message.code, 'code');
      requireString(message.newPassword, 'newPassword');
      return;
    case 'auth.signInWithCredential': {
      const credential = message.credential ?? message;
      requireRecord(credential, 'credential');
      requireString(credential.providerId, 'credential.providerId');
      for (const field of ['uid', 'email', 'displayName', 'photoURL', 'idToken', 'accessToken', 'refreshToken', 'secret', 'rawNonce', 'verificationId', 'verificationCode', 'phoneNumber', 'temporaryProof']) {
        const value = credential[field];
        const isNullableString = value === undefined || value === null || typeof value === 'string';
        requireShape(isNullableString, `credential.${field}`);
      }
      // An email credential's method and secret; the engine decides a missing one.
      for (const field of ['signInMethod', 'password']) {
        const value = credential[field];
        const isOptionalString = value === undefined || typeof value === 'string';
        requireShape(isOptionalString, `credential.${field}`);
      }
      return;
    }
    case 'auth.acceptIdentity':
    case 'auth.mockSignInResult':
      requireResolvedIdentity(message.identity);
      return;
    case 'auth.adminCreateUser':
      requireRecord(message.request, 'request');
      return;
    case 'auth.adminUpdateUser':
      requireString(message.uid, 'uid');
      requireRecord(message.request, 'request');
      return;
    case 'auth.adminDeleteUser':
    case 'auth.adminGetAccountStanding':
    case 'auth.adminRevokeRefreshTokens':
      requireString(message.uid, 'uid');
      return;
    case 'auth.restorePortSession':
      requireString(message.uid, 'uid');
      requireOptionalString(message.sessionKey, 'sessionKey');
      return;
    case 'auth.updateCurrentUser':
      requireOptionalString(message.sessionKey, 'sessionKey');
      return;
    case 'messaging.acknowledge': {
      requireString(message.subId, 'subId');
      requireString(message.messageId, 'messageId');
      const validStage = DELIVERY_STAGES.some(stage => stage === message.stage);
      requireShape(validStage, 'stage');
      return;
    }
    case 'messaging.send':
      requireOptionalBoolean(message.validateOnly, 'validateOnly');
      return;
    case 'messaging.getToken':
    case 'messaging.deleteToken':
    case 'messaging.register':
    case 'messaging.unregister':
      requireOptionalString(message.recipientId, 'recipientId');
      requireOptionalString(message.registrationId, 'registrationId');
      return;
    case 'presence.heartbeat':
    case 'presence.disconnect':
      requireString(message.clientId, 'clientId');
      return;
    case 'presence.update': {
      requireString(message.clientId, 'clientId');
      requireOptionalString(message.route, 'route');
      const visibility = message.visibility;
      const hasValidVisibility = visibility === undefined || visibility === 'visible' || visibility === 'hidden';
      requireShape(hasValidVisibility, 'visibility');
      return;
    }
    case 'listSubcollections':
      requireString(message.docPath, 'docPath');
      return;
    case 'setRules':
    case 'setFirestoreRules':
      requireString(message.source, 'source');
      return;
    case 'messaging.subscribeToTopic':
    case 'messaging.unsubscribeFromTopic': {
      requireString(message.topic, 'topic');
      const hasStringTokens = Array.isArray(message.tokens)
        && message.tokens.every(token => typeof token === 'string');
      requireShape(hasStringTokens, 'tokens');
      return;
    }
    case 'getDoc':
    case 'deleteDoc':
    case 'batchCommit':
    case 'txnCommit':
    case 'setDatabaseRules':
    case 'admin.getDocument':
    case 'admin.listDocuments':
    case 'admin.deleteDocument':
    case 'rtdb.setPriority':
    case 'rtdb.remove':
    case 'sandbox.clock':
    case 'rtdb.adminSnapshot':
    case 'rtdb.onDisconnectRemove':
    case 'rtdb.onDisconnectCancel':
    case 'rtdb.goOffline':
    case 'rtdb.goOnline':
    case 'listRootCollections':
    case 'auth.getIdToken':
    case 'auth.getIdTokenResult':
    case 'auth.reload':
    case 'auth.deleteUser':
    case 'auth.updateEmail':
    case 'auth.updatePassword':
      requireOptionalString(message.uid, 'uid');
      return;
    case 'auth.createUser':
    case 'auth.signInEmail':
    case 'auth.signInAnonymously':
    case 'auth.signOut':
    case 'auth.getCurrentUser':
    case 'auth.listUsers':
    case 'auth.adminClearUsers':
    case 'auth.getProviderConfig':
    case 'auth.getEmailEnumerationProtection':
    case 'storage.list': {
      const hasValidMax = message.maxResults === undefined || message.maxResults === null || (typeof message.maxResults === 'number' && Number.isFinite(message.maxResults));
      const hasValidToken = message.pageToken === undefined || message.pageToken === null || typeof message.pageToken === 'string';
      requireShape(hasValidMax, 'maxResults');
      requireShape(hasValidToken, 'pageToken');
      return;
    }
    case 'storage.listAll':
    case 'storage.getMetadata':
    case 'storage.getDownloadURL':
    case 'storage.getBlob':
    case 'storage.deleteObject':
    case 'getRuntimeEpoch':
    case 'retireRuntime':
    case 'getVersion':
    case 'exportState':
    case 'importState':
    case 'listCheckpoints':
    case 'getSnapshot':
    case 'resetAll':
      return;
    case 'appCheck.getToken':
    case 'appCheck.getLimitedUseToken':
    case 'appCheck.consumeToken':
      assertAppCheckArguments(method, message);
      return;
    case 'auth.blockingRespond':
      assertAuthBlockingRespondArguments(message);
      return;
    case 'auth.mfaGetSession': case 'auth.mfaStartTotpEnrollment': case 'auth.mfaEnrollTotp':
    case 'auth.mfaEnrollPhone': case 'auth.mfaUnenroll': case 'auth.mfaResolveSignIn':
      assertAuthMfaArguments(method, message);
      return;
    case 'crashlytics.recordError': case 'crashlytics.log': case 'crashlytics.flush':
    case 'crashlytics.setUserId': case 'crashlytics.setCustomKeys': case 'crashlytics.setCollectionEnabled':
    case 'crashlytics.checkForUnsentReports': case 'crashlytics.sendUnsentReports':
    case 'crashlytics.deleteUnsentReports': case 'crashlytics.getState':
      assertCrashlyticsArguments(method, message);
      return;
    default: {
      const unsupportedMethod: never = method;
      throw new FirebaseError('invalid-argument', `Unknown method: ${unsupportedMethod}`);
    }
  }
}
