/**
 * `firebase/app` in a Node process `@pyric/cli/register` activated against a
 * remote host (#1082): the exact Pyric client registry, bound by the bootstrap
 * to no sandbox. The served service modules beside this one reach the Node
 * host through each app's own hosted connection.
 */
import './bootstrap.js';
import {
  deleteApp as deletePyricApp,
  initializeApp as initializePyricApp,
  initializeServerApp as initializePyricServerApp,
  type FirebaseApp,
  type FirebaseAppSettings,
  type FirebaseOptions,
  type FirebaseServerApp,
  type FirebaseServerAppSettings,
} from 'pyric/app';
import { CLIENT_APP_OPTIONS_REGISTRY, type ClientAppScopeEntry } from '../storage-fetch-scope.js';
import { recordRemoteServerAppToken } from './server-app-session.js';

export {
  FirebaseError,
  getApp,
  getApps,
  onLog,
  registerVersion,
  SDK_VERSION,
  setLogLevel,
} from 'pyric/app';
export type {
  FirebaseApp,
  FirebaseAppSettings,
  FirebaseOptions,
  FirebaseServerApp,
  FirebaseServerAppSettings,
  LogCallback,
  LogEntry,
  LogLevel,
  LogOptions,
} from 'pyric/app';

function clientAppScopeRegistry(): Map<object, ClientAppScopeEntry> {
  const globals = globalThis as unknown as Record<symbol, Map<object, ClientAppScopeEntry> | undefined>;
  let registry = globals[CLIENT_APP_OPTIONS_REGISTRY];
  if (registry === undefined) {
    registry = new Map<object, ClientAppScopeEntry>();
    globals[CLIENT_APP_OPTIONS_REGISTRY] = registry;
  }
  return registry;
}

function recordClientAppScope(app: FirebaseApp): void {
  const opts = app.options;
  const entry: ClientAppScopeEntry = {
    ...(typeof opts.projectId === 'string' && opts.projectId.length > 0 ? { projectId: opts.projectId } : {}),
    ...(typeof opts.storageBucket === 'string' && opts.storageBucket.length > 0 ? { storageBucket: opts.storageBucket } : {}),
  };
  if (entry.projectId !== undefined || entry.storageBucket !== undefined) {
    clientAppScopeRegistry().set(app, entry);
  }
}

export function initializeApp(
  options?: FirebaseOptions,
  config?: FirebaseAppSettings | string,
): FirebaseApp {
  const app = initializePyricApp(options, config);
  recordClientAppScope(app);
  return app;
}

export async function deleteApp(app: FirebaseApp): Promise<void> {
  clientAppScopeRegistry().delete(app);
  return deletePyricApp(app);
}

export function initializeServerApp(
  options: FirebaseOptions | FirebaseApp | undefined,
  config?: FirebaseServerAppSettings,
): FirebaseServerApp;
export function initializeServerApp(
  config?: FirebaseServerAppSettings,
): FirebaseServerApp;
export function initializeServerApp(
  optionsOrConfig?: FirebaseOptions | FirebaseApp | FirebaseServerAppSettings,
  config?: FirebaseServerAppSettings,
): FirebaseServerApp {
  const serverApp = initializePyricServerApp(optionsOrConfig as FirebaseOptions, config);
  recordClientAppScope(serverApp);
  recordRemoteServerAppToken(serverApp);
  return serverApp;
}
