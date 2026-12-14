// Preloaded into `vite dev` with NODE_OPTIONS=--import. Stands in for the
// network beneath firebase-admin: https.request to Firebase's App Check JWKS
// endpoint is answered from JWKS_FILE, loopback traffic passes through, and
// every other outbound http, https, or fetch request is refused and logged.
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { registerHooks } from "node:module";
import { Readable } from "node:stream";

const JWKS_HOST = "firebaseappcheck.googleapis.com";
const JWKS_PATH = "/v1/jwks";
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const record = { served: [], refused: [], loadedUrls: [] };
globalThis[Symbol.for("pyric.scenario.jwksStandIn")] = record;

registerHooks({
  load(url, context, nextLoad) {
    record.loadedUrls.push(url);
    return nextLoad(url, context);
  },
});

function urlParts(url) {
  const parsed = new URL(String(url));
  return { hostname: parsed.hostname, path: parsed.pathname + parsed.search };
}

function target(args) {
  const [first, second] = args;
  const options =
    typeof first === "string" || first instanceof URL
      ? { ...(typeof second === "object" ? second : {}), ...urlParts(first) }
      : first ?? {};
  return { host: options.hostname ?? options.host ?? "localhost", path: options.path ?? "/" };
}

function callbackOf(args) {
  return args.find((arg) => typeof arg === "function");
}

function fakeRequest(callback, outcome) {
  const request = new EventEmitter();
  request.setTimeout = () => request;
  request.destroy = () => request;
  request.write = () => true;
  request.end = () => {
    process.nextTick(() => {
      if (outcome.error) return request.emit("error", outcome.error);
      const response = Readable.from([outcome.body]);
      response.statusCode = 200;
      response.statusMessage = "OK";
      response.headers = { "content-type": "application/json" };
      callback?.(response);
    });
    return request;
  };
  return request;
}

function installStandIn(moduleRef, scheme) {
  const real = moduleRef.request;
  moduleRef.request = function request(...args) {
    const { host, path } = target(args);
    if (LOOPBACK.has(host)) return real.apply(this, args);
    const isJwks = scheme === "https" && host === JWKS_HOST && path === JWKS_PATH;
    if (isJwks) {
      record.served.push(`${host}${path}`);
      return fakeRequest(callbackOf(args), { body: readFileSync(process.env.JWKS_FILE, "utf8") });
    }
    record.refused.push(`${host}${path}`);
    return fakeRequest(callbackOf(args), { error: new Error(`jwks stand-in refused ${host}`) });
  };
  moduleRef.get = function get(...args) {
    const request = moduleRef.request(...args);
    request.end();
    return request;
  };
}

installStandIn(http, "http");
installStandIn(https, "https");

const DISPATCHER_PREFIX = "undici.globalDispatcher.";
new Headers();
for (const slot of Object.getOwnPropertySymbols(globalThis)) {
  if (!Symbol.keyFor(slot)?.startsWith(DISPATCHER_PREFIX)) continue;
  const real = globalThis[slot];
  if (!real || typeof real.dispatch !== "function") continue;
  globalThis[slot] = new Proxy(real, {
    get(targetObj, prop) {
      if (prop === "dispatch") {
        return function refuseOutbound(opts, handler) {
          const host = new URL(String(opts.origin)).hostname;
          if (LOOPBACK.has(host)) return real.dispatch(opts, handler);
          record.refused.push(`${host}${opts.path ?? ""}`);
          throw new Error(`jwks stand-in refused ${host}`);
        };
      }
      const value = Reflect.get(targetObj, prop, targetObj);
      return typeof value === "function" ? value.bind(targetObj) : value;
    },
  });
}
