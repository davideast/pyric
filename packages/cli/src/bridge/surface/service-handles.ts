/**
 * Service handles resolved under the surface's held identity.
 *
 * The Firestore data plane reaches the sandbox through the shared dispatcher,
 * which already resolves identity for it. Database and Storage have no
 * forwarded tool family, so their operations open a handle here, and the
 * identity decides whether that handle bypasses rules (admin and default)
 * or enforces them (a uid, or unauthenticated).
 */
import { getAI, type AI } from 'pyric/ai';
import { getExistingSandboxAI } from 'pyric/ai/internal';
import { getCrashlyticsBroker, type CrashlyticsBroker } from 'pyric/crashlytics/internal';
import { getAdminDatabase, getDatabase, type Database } from 'pyric/database';
import { getAdminFirestore, getFirestore, type Firestore } from 'pyric/firestore';
import { getMessagingBroker, type MessagingBroker } from 'pyric/messaging/internal';
import { getStorageSandbox, type FirebaseStorage } from 'pyric/storage';
import { getAdminStorageSandbox, nameStorageBucket } from 'pyric/storage/internal';
import type { SandboxSurfaceContext } from './types.js';

/**
 * A Realtime Database handle for the held identity, on the instance `selector`
 * names (`instanceSelector` in `database-instance.ts`); absent is the default
 * instance. Each instance enforces its own rules.
 */
export function databaseFor(ctx: SandboxSurfaceContext, selector?: string): Database {
  if (ctx.identity.bypassesRules()) return getAdminDatabase(ctx.sandbox, selector);
  return getDatabase(ctx.sandbox.withAuth(ctx.identity.authState()), selector);
}

// ─── firestore lane ────────────────────────────────────────────────────
//
// The aggregate methods build a `Query` through the modular client shape
// (`collection`, `query`, `where`, `orderBy`, `limit`), which needs a live
// `Firestore` handle rather than the dispatcher's plain-object tool call.

/** A Cloud Firestore handle for the held identity, optionally targeting a named `databaseId`. */
export function firestoreFor(ctx: SandboxSurfaceContext, databaseId?: string): Firestore {
  if (ctx.identity.bypassesRules()) {
    if (databaseId !== undefined) return getAdminFirestore(ctx.sandbox, databaseId);
    return getAdminFirestore(ctx.sandbox);
  }
  const scoped = ctx.sandbox.withAuth(ctx.identity.authState());
  if (databaseId !== undefined) return getFirestore(scoped, databaseId);
  return getFirestore(scoped);
}

/** A Cloud Storage handle for the held identity. */
export function storageFor(ctx: SandboxSurfaceContext): FirebaseStorage {
  // Rules, and a simulation on this handle, see the default bucket under the
  // served app's name for it, as the app's own requests do (ST-H2-4).
  const handle = ctx.identity.bypassesRules()
    ? getAdminStorageSandbox(ctx.sandbox)
    : getStorageSandbox(ctx.sandbox.withAuth(ctx.identity.authState()));
  return nameStorageBucket(handle, ctx.storageBucketName?.());
}

/**
 * The sandbox's messaging broker. Every messaging method runs on the admin
 * send/control plane, which carries no rules identity of its own (the broker
 * treats every call the same, the way FCM's server API does), so this is not
 * routed through the held identity the way firestore, database, and storage
 * are.
 */
export function messagingBrokerFor(ctx: SandboxSurfaceContext): MessagingBroker {
  return getMessagingBroker(ctx.sandbox);
}

/**
 * The sandbox's Crashlytics broker. Like messaging and AI Logic, Crashlytics
 * holds local telemetry with no rules identity of its own.
 */
export function crashlyticsBrokerFor(ctx: SandboxSurfaceContext): CrashlyticsBroker {
  return ctx.liveCrashlyticsBroker ?? getCrashlyticsBroker(ctx.sandbox);
}

/**
 * The sandbox's already-resolved AI handle, or `undefined` when no broker has
 * been created yet. Read-only inspection methods (`ai_logic.status`,
 * `ai_logic.scripts`) use this so querying an unconfigured sandbox never locks
 * `brokersBySandbox` to `scripted` ahead of the app's first `getAI({ engine })`.
 */
export function existingAiFor(ctx: SandboxSurfaceContext): AI | undefined {
  return getExistingSandboxAI(ctx.sandbox);
}

/**
 * The sandbox's AI handle. AI Logic carries no rules identity of its own,
 * the way messaging does not, so this is not routed through the held
 * identity either. Returns the already-resolved broker when one exists
 * (including a host-configured `gemini`, `openai`, or `scripted` broker), or
 * quietly initializes the default `scripted` broker when none exists yet.
 */
export function aiFor(ctx: SandboxSurfaceContext): AI {
  const existing = getExistingSandboxAI(ctx.sandbox);
  if (existing !== undefined) return existing;
  const originalInfo = console.info;
  console.info = () => {};
  try {
    return getAI(ctx.sandbox);
  } finally {
    console.info = originalInfo;
  }
}

/** Bytes for a base64 payload. */
export function decodeBase64(contentBase64: string): Uint8Array {
  return new Uint8Array(Buffer.from(contentBase64, 'base64'));
}

/** Base64 for a byte payload. */
export function encodeBase64(bytes: ArrayBuffer): string {
  return Buffer.from(bytes).toString('base64');
}
