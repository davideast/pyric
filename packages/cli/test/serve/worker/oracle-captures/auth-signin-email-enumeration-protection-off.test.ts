import 'fake-indexeddb/auto';
import { describe, expect, it } from 'bun:test';
import { WebSocket } from 'ws';
import { deleteApp, FirebaseError, type FirebaseApp } from 'pyric/app';
import { createAppForSandbox } from 'pyric/app/internal';
import { EmailAuthProvider, sandbox as authSandbox } from 'pyric/auth';
import { createMemoryBackend } from 'pyric/sandbox';
import type { BridgeMessage } from '../../../../src/bridge/protocol.js';
import { createHostedRuntime } from '../../../../src/serve/hosted/runtime.js';
import * as clientAuth from '../../../../src/serve/worker/client/auth.js';
import { getHostedFirestore } from '../../../../src/serve/worker/client/websocket-connection.js';
import { ensureAuth, handleMessage, type HostCtx, type PortLike } from '../../../../src/serve/worker/host.js';
import type { InboundMessage, OutboundMessage } from '../../../../src/serve/worker/protocol.js';
import { type FakePort, makeHostCtx, portPair, until } from '../integration-support.js';
import {
  EEP_OFF_NOT_COMPARED,
  replayAuthSignInEmailEnumerationProtectionOff,
  type AuthEmailEnumerationProtectionOffReplaySession,
} from '../../../../../conformance/src/auth-signin-email-enumeration-protection-off-replay.ts';
import { expectReplay, load, restoreSharedWorker } from './support.ts';

const PROJECT_ID = 'demo-auth-eep-off';
const VALID_PASSWORD = 'ProbePassword!123';
const WRONG_PASSWORD = 'DefinitelyWrong!999';
let activeHostCtx: HostCtx | null = null;
let appSeq = 0;

function makeInMemoryHostedPersistence() {
  const storageStub = {
    scoped: () => storageStub,
    reset: async () => {},
    close: async () => {},
    objectFile: async () => undefined,
    uploadProgress: async () => undefined,
    appendUpload: async () => ({ received: 0, size: 0 }),
  };
  return {
    backend: createMemoryBackend(),
    storage: storageStub,
    checkpoints: {},
    state: { seed: async () => false },
    repairedObjects: [],
    sweep: Promise.resolve({ removed: 0, bytesRemoved: 0 }),
    close() {},
    status: () => ({ state: 'healthy' as const }),
    onFailure: () => () => {},
    markUnhealthy() {},
  };
}

function installSharedWorkerForHost(ctx: HostCtx): void {
  activeHostCtx = ctx;
  (globalThis as { SharedWorker?: unknown }).SharedWorker = class {
    port: FakePort;
    addEventListener() {}
    constructor(_url: unknown, _opts: unknown) {
      let targetCtx = ctx;
      if (activeHostCtx !== null) {
        targetCtx = activeHostCtx;
      }
      const { a: clientPort, b: hostPort } = portPair();
      const hostPortLike: PortLike = {
        postMessage: (message: OutboundMessage) => hostPort.postMessage(message),
      };
      hostPort.onmessage = (event) => {
        void handleMessage(targetCtx, hostPortLike, event.data as InboundMessage);
      };
      this.port = clientPort;
    }
  };
}

async function servedWorkerEepOffSession(): Promise<AuthEmailEnumerationProtectionOffReplaySession> {
  const ctx = await makeHostCtx();
  ctx.appOptions = { projectId: PROJECT_ID };
  const hostAuth = ensureAuth(ctx);
  installSharedWorkerForHost(ctx);

  const servedAuth = await import('../../../../src/serve/entries/auth.js');
  appSeq += 1;
  const runNum = appSeq;
  const app: FirebaseApp = createAppForSandbox(
    ctx.sandbox,
    { projectId: PROJECT_ID, apiKey: 'demo-worker-eep-off-key' },
    `served-eep-off-${runNum}`,
  );
  const auth = servedAuth.getAuth(app);
  const existingUid = `served-eep-off-existing-${runNum}`;
  const existingEmail = `served-eep-off-existing-${runNum}@example.com`;
  const passwordlessUid = `served-eep-off-passwordless-${runNum}`;
  const passwordlessEmail = `served-eep-off-passwordless-${runNum}@example.com`;
  const disabledUid = `served-eep-off-disabled-${runNum}`;
  const disabledEmail = `served-eep-off-disabled-${runNum}@example.com`;
  const unknownEmail = `served-eep-off-unknown-${runNum}@example.com`;

  authSandbox.createUser(hostAuth, {
    uid: existingUid,
    email: existingEmail,
    password: VALID_PASSWORD,
  });
  authSandbox.createUser(hostAuth, {
    uid: passwordlessUid,
    email: passwordlessEmail,
  });
  authSandbox.createUser(hostAuth, {
    uid: disabledUid,
    email: disabledEmail,
    password: VALID_PASSWORD,
    disabled: true,
  });
  await clientAuth.setEmailEnumerationProtection(auth as unknown as clientAuth.ClientAuth, false);

  return {
    context: {
      auth: auth as never,
      firebaseErrorCtor: FirebaseError,
      unknownEmail,
      existingEmail,
      passwordlessEmail,
      disabledEmail,
      validPassword: VALID_PASSWORD,
      wrongPassword: WRONG_PASSWORD,
      uidsToScrub: [existingUid, passwordlessUid, disabledUid],
      signInWithEmailAndPassword: (inst, email, password) =>
        servedAuth.signInWithEmailAndPassword(inst as never, email, password) as never,
      signInWithEmailCredential: (inst, email, password) =>
        servedAuth.signInWithCredential(
          inst as never,
          servedAuth.EmailAuthProvider.credential(email, password),
        ) as never,
      signOut: (inst) => servedAuth.signOut(inst as never),
    },
    getEmailEnumerationProtection: () =>
      clientAuth.getEmailEnumerationProtection(auth as unknown as clientAuth.ClientAuth),
    cleanup: async () => {
      try {
        await deleteApp(app);
      } catch {
        // Best-effort app disposal.
      }
      ctx.sandbox.dispose();
    },
  };
}

async function nodeHostedEepOffSession(): Promise<AuthEmailEnumerationProtectionOffReplaySession> {
  const projectDir = process.cwd();
  const sockets = new Map<string, { send(data: string): void }>();
  const persistence = makeInMemoryHostedPersistence();
  appSeq += 1;
  const runNum = appSeq;

  const runtime = await createHostedRuntime(
    {
      rules: null,
      rulesHash: null,
      databaseRules: null,
      databaseRulesHash: null,
      bridgeUrl: '/__pyric/sandbox',
      seed: null,
      capture: false,
      hosted: true,
      permissive: false,
      projectKey: PROJECT_ID,
      sessionToken: `tok-hosted-eep-off-${runNum}`,
      appOptions: { projectId: PROJECT_ID },
    },
    'http://127.0.0.1:4400',
    (frame) => {
      const forwardsToSocket =
        frame.type === 'worker-message-result' ||
        frame.type === 'worker-res' ||
        frame.type === 'worker-snap';
      if (!forwardsToSocket) {
        return;
      }
      const sessionId = frame.clientSessionId;
      if (typeof sessionId !== 'string') {
        return;
      }
      const socket = sockets.get(sessionId);
      if (socket !== undefined) {
        socket.send(JSON.stringify(frame));
      }
    },
    projectDir,
    { persistence: persistence as never, record: false },
  );

  let nextSession = 0;
  const server = Bun.serve<{ sessionId: string }>({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request, bunServer) {
      nextSession += 1;
      const sessionId = `hosted-eep-off-${runNum}-${nextSession}`;
      if (bunServer.upgrade(request, { data: { sessionId } })) {
        return undefined;
      }
      return new Response('upgrade required', { status: 426 });
    },
    websocket: {
      open(socket) {
        sockets.set(socket.data.sessionId, socket);
      },
      message(socket, raw) {
        const message = JSON.parse(String(raw)) as BridgeMessage;
        if (message.type === 'attach') {
          socket.send(
            JSON.stringify({
              type: 'attach-ack',
              protocol: 1,
              bridgeVersion: 'test',
              peerConnected: true,
              clientSessionId: socket.data.sessionId,
              projectKey: PROJECT_ID,
              hostInstanceId: runtime.instanceId,
              capabilities: ['worker-port', 'worker-relay'],
            } satisfies BridgeMessage),
          );
          return;
        }
        if (message.type === 'worker-message') {
          runtime.receive({
            type: 'worker-message',
            clientSessionId: socket.data.sessionId,
            message: message.message,
            platform: 'node',
          });
          return;
        }
        const isRelayFrame =
          message.type === 'worker-op' ||
          message.type === 'worker-sub' ||
          message.type === 'worker-unsub';
        if (isRelayFrame) {
          runtime.receive({
            ...message,
            clientSessionId: socket.data.sessionId,
          });
        }
      },
      close(socket) {
        sockets.delete(socket.data.sessionId);
        runtime.receive({
          type: 'worker-client-disconnect',
          clientSessionId: socket.data.sessionId,
        });
      },
    },
  });

  const wsUrl = `ws://127.0.0.1:${server.port}/__pyric/sandbox`;
  const previousWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
  (globalThis as { WebSocket?: unknown }).WebSocket = WebSocket;

  const openClientAuth = async (label: string) => {
    let attached = false;
    const clientDb = getHostedFirestore({
      url: wsUrl,
      projectKey: PROJECT_ID,
      retryInitialConnection: false,
      onConnection: (state) => {
        if (state === 'attached') {
          attached = true;
        }
      },
    });
    await until(() => attached, `hosted Auth EEP-off attach (${label})`);
    return { clientDb, auth: clientAuth.getAuth(clientDb) };
  };

  const existingUid = `hosted-eep-off-existing-${runNum}`;
  const existingEmail = `hosted-eep-off-existing-${runNum}@example.com`;
  const passwordlessUid = `hosted-eep-off-passwordless-${runNum}`;
  const passwordlessEmail = `hosted-eep-off-passwordless-${runNum}@example.com`;
  const disabledUid = `hosted-eep-off-disabled-${runNum}`;
  const disabledEmail = `hosted-eep-off-disabled-${runNum}@example.com`;
  const unknownEmail = `hosted-eep-off-unknown-${runNum}@example.com`;

  let subject: Awaited<ReturnType<typeof openClientAuth>>;
  try {
    const seeder = await openClientAuth('seeder');
    try {
      await clientAuth.adminCreateUser(seeder.auth, {
        uid: existingUid,
        email: existingEmail,
        password: VALID_PASSWORD,
      });
      await clientAuth.adminCreateUser(seeder.auth, {
        uid: passwordlessUid,
        email: passwordlessEmail,
      });
      await clientAuth.adminCreateUser(seeder.auth, {
        uid: disabledUid,
        email: disabledEmail,
        password: VALID_PASSWORD,
        disabled: true,
      });
      await clientAuth.setEmailEnumerationProtection(seeder.auth, false);
    } finally {
      seeder.clientDb.port.close();
    }

    subject = await openClientAuth('subject');
  } catch (err) {
    await runtime.close();
    await server.stop(true);
    (globalThis as { WebSocket?: unknown }).WebSocket = previousWebSocket;
    throw err;
  }

  return {
    context: {
      auth: subject.auth as never,
      firebaseErrorCtor: FirebaseError,
      unknownEmail,
      existingEmail,
      passwordlessEmail,
      disabledEmail,
      validPassword: VALID_PASSWORD,
      wrongPassword: WRONG_PASSWORD,
      uidsToScrub: [existingUid, passwordlessUid, disabledUid],
      signInWithEmailAndPassword: (inst, email, password) =>
        clientAuth.signInWithEmailAndPassword(inst as never, email, password) as never,
      signInWithEmailCredential: (inst, email, password) =>
        clientAuth.signInWithCredential(
          inst as never,
          EmailAuthProvider.credential(email, password),
        ) as never,
      signOut: (inst) => clientAuth.signOut(inst as never),
    },
    getEmailEnumerationProtection: () => clientAuth.getEmailEnumerationProtection(subject.auth),
    cleanup: async () => {
      try {
        subject.clientDb.port.close();
      } catch {
        // Ignore already-closed port.
      }
      await runtime.close();
      await server.stop(true);
      (globalThis as { WebSocket?: unknown }).WebSocket = previousWebSocket;
    },
  };
}

describe('Auth sign-in with Email Enumeration Protection off oracle capture (SharedWorker + Node host)', () => {
  restoreSharedWorker();

  it('SharedWorker: auth-signin-email-enumeration-protection-off (auth#14a, auth#15b)', async () => {
    const production = load('auth-signin-email-enumeration-protection-off');
    expect(production.emailPrivacy).toEqual({
      enabledDuringCapture: false,
      readinessConfirmedViaSignInMethods: true,
    });
    const pyric = await replayAuthSignInEmailEnumerationProtectionOff(
      await servedWorkerEepOffSession(),
    );
    expectReplay({ production, pyric, notCompared: EEP_OFF_NOT_COMPARED });
  });

  it('Node host WebSocket: auth-signin-email-enumeration-protection-off (auth#14a, auth#15b)', async () => {
    const production = load('auth-signin-email-enumeration-protection-off');
    expect(production.emailPrivacy).toEqual({
      enabledDuringCapture: false,
      readinessConfirmedViaSignInMethods: true,
    });
    const pyric = await replayAuthSignInEmailEnumerationProtectionOff(
      await nodeHostedEepOffSession(),
    );
    expectReplay({ production, pyric, notCompared: EEP_OFF_NOT_COMPARED });
  });
});
