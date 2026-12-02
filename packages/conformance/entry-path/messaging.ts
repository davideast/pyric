/**
 * Entry-path conformance program — `pyric/app` + `pyric/messaging`.
 *
 * Verifies import -> initialize -> register token (`getToken`) -> stable
 * cached read -> `deleteToken` cleanup.
 */
import { initializeApp } from 'pyric/app';
import { deleteToken, getMessaging, getToken, isSupported } from 'pyric/messaging';

export async function run(): Promise<void> {
  const app = initializeApp({ projectId: 'entry-path-project' });
  const supported = await isSupported();
  if (typeof supported !== 'boolean') {
    throw new Error('messaging isSupported() did not return a boolean');
  }
  const messaging = getMessaging(app);
  if (getMessaging(app) !== messaging) {
    throw new Error('getMessaging(app) did not return a cached singleton handle');
  }
  const token = await getToken(messaging);
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('getToken(messaging) returned an empty token');
  }
  const same = await getToken(messaging);
  if (same !== token) {
    throw new Error('Second getToken(messaging) call did not return the registered token');
  }
  const deleted = await deleteToken(messaging);
  if (deleted !== true) {
    throw new Error('deleteToken(messaging) did not report successful cleanup');
  }
}
