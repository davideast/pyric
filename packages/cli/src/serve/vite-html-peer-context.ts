import { AsyncLocalStorage } from 'node:async_hooks';

export interface ViteHtmlPeerContext {
  localPeer: boolean;
  remoteClient: boolean;
}

export const viteHtmlPeerStorage = new AsyncLocalStorage<ViteHtmlPeerContext>();

/** Current Vite dev request peer context while `transformIndexHtml` runs, if inside a request. */
export function currentViteHtmlPeerContext(): ViteHtmlPeerContext | undefined {
  return viteHtmlPeerStorage.getStore();
}
