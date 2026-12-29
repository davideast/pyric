import { stampHostedTarget } from './runtime/hosted-target.js';
import type { OwnersConfig } from './owners-config.js';
import { REACT_BOOTSTRAP } from './react-bootstrap.js';
import { SANDBOX_BUILD_MARKER } from './sandbox-marker.js';
import { importMapFirebaseEntries, type AiMode } from './firebase-module-swap.js';

/**
 * The import-map targets, specifier to served URL, for one AI mode. Derived
 * from the shared swap table, so the Vite resolver serves the same modules.
 * In production AI mode `firebase/ai` goes to the Firebase SDK that
 * `pyric sandbox` builds from the project's `firebase` install.
 */
export function sdkImportMap(mode: AiMode = 'sandbox'): Record<string, string> {
  const imports: Record<string, string> = {};
  for (const [specifier, entryKey] of importMapFirebaseEntries(mode)) {
    imports[specifier] = `/__pyric/sdk/${entryKey}.js`;
  }
  return imports;
}

/** Inject the sandbox import map and boot tags before application modules. */
export interface ServeTagOptions {
  importMap?: Record<string, string>;
  /** Selects the import map when `importMap` is absent. Defaults to sandbox. */
  aiMode?: AiMode;
  workerVersion?: string;
  forceInPage?: boolean;
  hosted?: { projectKey: string; instanceId?: string };
  /** The project's listener-owner settings, applied on the page before any listener opens. */
  owners?: OwnersConfig;
  /** Per-boot session capability token stamped for local-peer navigations only. */
  sessionToken?: string;
  /** Configured maximum bridge frame size in bytes (omitted when at default). */
  maxFrameBytes?: number;
  /**
   * True when serving HTML to a non-loopback peer. Declares the Node host
   * without stamping the project path, host instance id, or session token so
   * the browser shows the loopback-only refusal instead of starting a worker.
   */
  remotePeer?: boolean;
}

export function injectServeTags(html: string, options: ServeTagOptions = {}): string {
  const isRemotePeer = options.remotePeer === true;
  const projectKey = isRemotePeer ? undefined : options.hosted?.projectKey;
  const instanceId = isRemotePeer ? undefined : options.hosted?.instanceId;
  const sessionToken = isRemotePeer ? undefined : options.sessionToken;
  const stampOptions =
    options.hosted !== undefined
      ? { hosted: true, maxFrameBytes: isRemotePeer ? undefined : options.maxFrameBytes }
      : undefined;
  return stampHostedTarget(
    injectRuntimeTags(html, options),
    projectKey,
    options.owners,
    instanceId,
    sessionToken,
    stampOptions,
  );
}

function injectRuntimeTags(html: string, options: ServeTagOptions): string {
  const importMap = options.importMap ?? sdkImportMap(options.aiMode);
  const { workerVersion, forceInPage = false } = options;
  const marker = 'data-pyric-serve';
  const isAlreadyInjected = html.includes(marker);
  if (isAlreadyInjected) return html;
  // A sandbox build already bundles its runtime. Adding the import map and
  // init module would boot a second backend; only the staleness stamp belongs.
  const isSandboxBuild = html.includes(SANDBOX_BUILD_MARKER);
  const hasWorkerVersion = Boolean(workerVersion);
  if (isSandboxBuild) {
    const needsVersionStamp = hasWorkerVersion && !html.includes('pyric-worker-v');
    const hasReactBootstrap = html.includes('data-pyric-react-hook');
    let meta = (hasReactBootstrap ? '' : REACT_BOOTSTRAP);
    if (needsVersionStamp) meta += `<meta name="pyric-worker-v" content="${workerVersion}" ${marker}>`;
    const hasNoRuntimeStamp = meta.length === 0;
    if (hasNoRuntimeStamp) return html;
    const headTag = /<head[^>]*>/i.exec(html);
    const hasHeadTag = headTag !== null;
    if (hasHeadTag) {
      const at = headTag.index + headTag[0].length;
      return html.slice(0, at) + meta + html.slice(at);
    }
    return meta + html;
  }

  // SharedWorkers survive page reloads, so the page compares this served hash
  // with the worker's baked hash and can offer an explicit worker update.
  const versionMeta = hasWorkerVersion
    ? `<meta name="pyric-worker-v" content="${workerVersion}" ${marker}>`
    : '';
  // Bridge mode must select the in-page backend before any application module
  // runs, otherwise the agent and application would use different sandboxes.
  const forceTag = forceInPage
    ? `<script ${marker}>globalThis.__PYRIC_FORCE_INPAGE__=true;</script>`
    : '';
  const tags =
    REACT_BOOTSTRAP +
    versionMeta +
    forceTag +
    `<script type="importmap" ${marker}>${JSON.stringify({ imports: importMap })}</script>` +
    `<script type="module" src="/__pyric/sdk/init.js" ${marker}></script>`;
  const head = /<head[^>]*>/i.exec(html);
  const hasHead = head !== null;
  if (hasHead) {
    const at = head.index + head[0].length;
    return html.slice(0, at) + tags + html.slice(at);
  }
  const htmlTag = /<html[^>]*>/i.exec(html);
  const hasHtmlTag = htmlTag !== null;
  if (hasHtmlTag) {
    const at = htmlTag.index + htmlTag[0].length;
    return html.slice(0, at) + tags + html.slice(at);
  }
  return tags + html;
}
