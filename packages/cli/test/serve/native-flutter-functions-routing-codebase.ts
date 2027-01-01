/**
 * Staged `firebase-functions` codebase and `firebase.json` Hosting rewrites for
 * `native-flutter-functions-routing-conformance.test.ts`.
 *
 * Kept separate from `packages/conformance/src/capture/functions-callable/fixture`
 * so the oracle capture fixture stays frozen. Every export runs inside a real
 * `spawnFunctionsChild` process behind `createFunctionsHttpGateway`.
 */

export const ROUTING_STATIC_SHADOW_PATH = '/api/staticShadow';

export const ROUTING_FIREBASE_JSON = {
  hosting: {
    public: 'public',
    rewrites: [
      { source: '/itemsEchoAlias', function: 'itemsEchoV2' },
      { source: '/api/itemsEcho', function: 'itemsEchoV2' },
      { source: '/api/itemsStream', function: 'itemsStreamV2' },
      { source: '/api/itemsEnforced', function: 'itemsEnforcedV2' },
      {
        source: '/api/euItems',
        function: { functionId: 'regionalItemsV2', region: 'europe-west1' },
      },
      {
        source: '/api/euLegacy',
        function: 'regionalItemsV2',
        region: 'europe-west1',
      },
      {
        source: '/api/euWrongRegion',
        function: { functionId: 'regionalItemsV2', region: 'us-east1' },
      },
      { source: '/api/multiAmbiguous', function: 'multiRegionItemsV2' },
      {
        source: '/api/multiAsia',
        function: { functionId: 'multiRegionItemsV2', region: 'asia-northeast1' },
      },
      { source: ROUTING_STATIC_SHADOW_PATH, function: 'neverCalledSentinel' },
      { regex: '^/rx/items$', function: 'itemsEchoV2' },
      { source: '/api/shadowed', destination: '/index.html' },
      { source: '/api/shadowed', function: 'neverCalledSentinel' },
      { source: '/api/missingFn', function: 'doesNotExist' },
    ],
  },
} as const;

export function buildRoutingFunctionsIndexCjs(hostLabel: string): string {
  const encodedLabel = JSON.stringify(hostLabel);
  return `'use strict';

const { HttpsError, onCall, onRequest } = require('firebase-functions/v2/https');
const functionsV1 = require('firebase-functions/v1');

const HOST_LABEL = ${encodedLabel};

function authReport(auth) {
  if (auth === undefined || auth === null) {
    return { present: false, uid: null, uidMatchesSub: false, aud: null };
  }
  const token = auth.token || {};
  return {
    present: true,
    uid: typeof auth.uid === 'string' ? auth.uid : null,
    uidMatchesSub: auth.uid === token.sub,
    aud: typeof token.aud === 'string' ? token.aud : null,
  };
}

function appReport(app) {
  if (app === undefined || app === null) {
    return { present: false, appId: null, alreadyConsumed: null };
  }
  return {
    present: true,
    appId: typeof app.appId === 'string' ? app.appId : null,
    alreadyConsumed: typeof app.alreadyConsumed === 'boolean' ? app.alreadyConsumed : null,
  };
}

function rawRequestReport(rawRequest) {
  if (!rawRequest) {
    return null;
  }
  const headers = rawRequest.headers || {};
  return {
    method: rawRequest.method || null,
    url: rawRequest.url || null,
    originalUrl: rawRequest.originalUrl || null,
    host: typeof headers.host === 'string' ? headers.host : null,
    xForwardedHost:
      typeof headers['x-forwarded-host'] === 'string'
        ? headers['x-forwarded-host']
        : null,
    xOriginalUrl:
      typeof headers['x-original-url'] === 'string'
        ? headers['x-original-url']
        : null,
    cookie: typeof headers.cookie === 'string' ? headers.cookie : null,
  };
}

function dispatch(exportName, region, data, context) {
  if (data !== null && typeof data === 'object' && data.mode === 'throw') {
    throw new HttpsError(data.code || 'invalid-argument', data.message || 'failed', data.details);
  }
  return {
    hostLabel: HOST_LABEL,
    exportName,
    region,
    data,
    auth: authReport(context.auth),
    app: appReport(context.app),
    rawRequest: rawRequestReport(context.rawRequest),
  };
}

exports.itemsEchoV2 = onCall({ region: 'us-central1' }, (request) =>
  dispatch('itemsEchoV2', 'us-central1', request.data, request),
);

exports.itemsEchoV1 = functionsV1.https.onCall((data, context) =>
  dispatch('itemsEchoV1', 'us-central1', data, context),
);

exports.items = {
  echo: onCall({ region: 'us-central1' }, (request) =>
    dispatch('items-echo', 'us-central1', request.data, request),
  ),
};

exports.items_underscore_v2 = onCall({ region: 'us-central1' }, (request) =>
  dispatch('items_underscore_v2', 'us-central1', request.data, request),
);

exports.regionalItemsV2 = onCall({ region: 'europe-west1' }, (request) =>
  dispatch('regionalItemsV2', 'europe-west1', request.data, request),
);

exports.multiRegionItemsV2 = onCall(
  { region: ['europe-west1', 'asia-northeast1'] },
  (request) => dispatch('multiRegionItemsV2', 'multi', request.data, request),
);

exports.echoItem = onCall({ region: 'us-central1' }, (request) =>
  dispatch('echoItem', 'us-central1', request.data, request),
);

exports.EchoItem = onCall({ region: 'us-central1' }, (request) =>
  dispatch('EchoItem', 'us-central1', request.data, request),
);

exports.itemsEnforcedV2 = onCall(
  { region: 'us-central1', enforceAppCheck: true },
  (request) => dispatch('itemsEnforcedV2', 'us-central1', request.data, request),
);

exports.itemsConsumeV2 = onCall(
  { region: 'us-central1', enforceAppCheck: true, consumeAppCheckToken: true },
  (request) => dispatch('itemsConsumeV2', 'us-central1', request.data, request),
);

exports.itemsStreamV2 = onCall({ region: 'us-central1' }, async (request, response) => {
  const data = request.data && typeof request.data === 'object' ? request.data : {};
  const chunks = Array.isArray(data.chunks) ? data.chunks : ['items/item-1', 'items/item-2'];
  for (const chunk of chunks) {
    await response.sendChunk(chunk);
  }
  return {
    hostLabel: HOST_LABEL,
    exportName: 'itemsStreamV2',
    count: chunks.length,
    rawUrl: request.rawRequest ? request.rawRequest.url : null,
    xOriginalUrl:
      request.rawRequest && typeof request.rawRequest.headers['x-original-url'] === 'string'
        ? request.rawRequest.headers['x-original-url']
        : null,
  };
});

exports.itemsRawHttp = onRequest({ region: 'us-central1' }, (_req, res) => {
  res.status(200).json({ result: { exportName: 'itemsRawHttp', hostLabel: HOST_LABEL } });
});

exports.neverCalledSentinel = onCall({ region: 'us-central1' }, (request) =>
  dispatch('neverCalledSentinel', 'us-central1', request.data, request),
);
`;
}
