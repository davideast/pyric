/**
 * Local sandbox `RecaptchaVerifier` implementation mirroring `firebase/auth`.
 *
 * Designed to run isomorphically across Node, Bun, and Browser environments:
 * when a DOM `document` is present it validates container elements and mounts
 * a lightweight marker node on `render()`, and in headless JS runtimes it
 * auto-resolves deterministic sandbox tokens so phone auth flows run without
 * external reCAPTCHA infrastructure.
 */
import { getClock } from '../sandbox/clock.js';
import { makeAuthError } from './auth-errors.js';
import { SandboxBackend } from './sandbox-backend.js';
import type { AuthProjectStore } from './sandbox/project-store.js';
import { targetOf } from './target.js';
import type { Auth } from './types.js';
import type { ApplicationVerifier, RecaptchaParameters } from './types-mfa.js';

interface DomContainerLike {
  hasChildNodes?: () => boolean;
  appendChild?: (node: unknown) => unknown;
  removeChild?: (node: unknown) => unknown;
  ownerDocument?: { createElement?: (tag: string) => unknown } | null;
}

interface RecaptchaVerifierState {
  readonly auth: Auth;
  readonly container: DomContainerLike | null;
  readonly parameters: RecaptchaParameters;
  readonly isInvisible: boolean;
  destroyed: boolean;
  widgetId: number | null;
  renderPromise: Promise<number> | null;
  renderedNode: unknown;
  verifyCount: number;
}

const RECAPTCHA_STATES = new WeakMap<RecaptchaVerifier, RecaptchaVerifierState>();
const RECAPTCHA_CONFIGS = new WeakMap<AuthProjectStore, { initializedAtMs: number }>();
let nextWidgetId = 1;

function assertValidAuthHandle(auth: Auth): void {
  if (typeof auth !== 'object' || auth === null) {
    throw makeAuthError('auth/argument-error', 'RecaptchaVerifier: auth must be an Auth instance.');
  }
}

function resolveContainer(
  containerOrId: HTMLElement | string,
  isInvisible: boolean,
): DomContainerLike | null {
  if (typeof containerOrId === 'string') {
    if (containerOrId.trim() === '') {
      throw makeAuthError(
        'auth/argument-error',
        'RecaptchaVerifier: container element ID must be a non-empty string.',
      );
    }
    const doc = (globalThis as { document?: { getElementById?: (id: string) => unknown } }).document;
    if (doc !== undefined && typeof doc.getElementById === 'function') {
      const element = doc.getElementById(containerOrId) as DomContainerLike | null;
      if (element === null) {
        throw makeAuthError(
          'auth/argument-error',
          `RecaptchaVerifier: no element found for container ID "${containerOrId}".`,
        );
      }
      if (!isInvisible && typeof element.hasChildNodes === 'function' && element.hasChildNodes()) {
        throw makeAuthError(
          'auth/argument-error',
          'RecaptchaVerifier: visible reCAPTCHA container element must be empty.',
        );
      }
      return element;
    }
    return null;
  }
  if (typeof containerOrId === 'object' && containerOrId !== null) {
    const element = containerOrId as unknown as DomContainerLike;
    if (!isInvisible && typeof element.hasChildNodes === 'function' && element.hasChildNodes()) {
      throw makeAuthError(
        'auth/argument-error',
        'RecaptchaVerifier: visible reCAPTCHA container element must be empty.',
      );
    }
    return element;
  }
  throw makeAuthError(
    'auth/argument-error',
    'RecaptchaVerifier: containerOrId must be a DOM element or element ID string.',
  );
}

function requireActiveState(verifier: RecaptchaVerifier): RecaptchaVerifierState {
  const state = RECAPTCHA_STATES.get(verifier);
  if (state === undefined || state.destroyed) {
    throw makeAuthError(
      'auth/internal-error',
      'RecaptchaVerifier instance has already been cleared.',
    );
  }
  return state;
}

function invokeCallback(parameters: RecaptchaParameters, token: string): void {
  const cb = parameters.callback;
  if (typeof cb === 'function') {
    cb(token);
  }
}

/**
 * Sandbox-backed `RecaptchaVerifier` implementing `ApplicationVerifier`.
 * Stores internal state off-instance so its structural TypeScript shape matches
 * upstream `firebase/auth` without private member branding.
 */
export class RecaptchaVerifier implements ApplicationVerifier {
  readonly type = 'recaptcha' as const;

  constructor(
    authExtern: Auth,
    containerOrId: HTMLElement | string,
    parameters: RecaptchaParameters = {},
  ) {
    assertValidAuthHandle(authExtern);
    if (parameters !== undefined && typeof parameters !== 'object') {
      throw makeAuthError('auth/argument-error', 'RecaptchaVerifier: parameters must be an object.');
    }
    const params: RecaptchaParameters = { ...parameters };
    if ('sitekey' in params && params['sitekey'] !== undefined) {
      throw makeAuthError(
        'auth/argument-error',
        'RecaptchaVerifier: custom sitekey is not allowed.',
      );
    }
    const isInvisible = params.size === 'invisible';
    const container = resolveContainer(containerOrId, isInvisible);
    RECAPTCHA_STATES.set(this, {
      auth: authExtern,
      container,
      parameters: params,
      isInvisible,
      destroyed: false,
      widgetId: null,
      renderPromise: null,
      renderedNode: null,
      verifyCount: 0,
    });
  }

  render(): Promise<number> {
    let state: RecaptchaVerifierState;
    try {
      state = requireActiveState(this);
    } catch (error) {
      return Promise.reject(error);
    }
    if (state.renderPromise !== null) {
      return state.renderPromise;
    }
    state.renderPromise = Promise.resolve().then(() => {
      requireActiveState(this);
      if (state.widgetId === null) {
        state.widgetId = nextWidgetId++;
      }
      if (!state.isInvisible && state.renderedNode === null && state.container !== null) {
        const doc =
          state.container.ownerDocument ??
          (globalThis as { document?: { createElement?: (tag: string) => unknown } }).document;
        if (
          doc !== undefined &&
          doc !== null &&
          typeof doc.createElement === 'function' &&
          typeof state.container.appendChild === 'function'
        ) {
          const widgetNode = doc.createElement('div') as { setAttribute?: (k: string, v: string) => void };
          widgetNode.setAttribute?.('data-pyric-recaptcha', String(state.widgetId));
          state.container.appendChild(widgetNode);
          state.renderedNode = widgetNode;
        }
      }
      return state.widgetId;
    });
    return state.renderPromise;
  }

  async verify(): Promise<string> {
    const state = requireActiveState(this);
    const widgetId = await this.render();
    requireActiveState(this);
    state.verifyCount += 1;
    const token = `sandbox-recaptcha-token-${widgetId}-${state.verifyCount}`;
    invokeCallback(state.parameters, token);
    return token;
  }

  clear(): void {
    const state = requireActiveState(this);
    state.destroyed = true;
    if (
      state.renderedNode !== null &&
      state.container !== null &&
      typeof state.container.removeChild === 'function'
    ) {
      try {
        state.container.removeChild(state.renderedNode);
      } catch {
        // Ignore if caller already cleared the DOM container.
      }
      state.renderedNode = null;
    }
  }
}

/**
 * Initialize and cache sandbox reCAPTCHA configuration for `auth` (`@firebase/auth` parity).
 */
export async function initializeRecaptchaConfig(auth: Auth): Promise<void> {
  assertValidAuthHandle(auth);
  const target = targetOf(auth);
  const store = SandboxBackend.projectStoreOf(target.backend);
  RECAPTCHA_CONFIGS.set(store, { initializedAtMs: getClock(target.sandbox).now() });
}

/** Return whether `initializeRecaptchaConfig(auth)` has populated sandbox reCAPTCHA config. */
export function hasInitializedRecaptchaConfig(auth: Auth): boolean {
  const target = targetOf(auth);
  const store = SandboxBackend.projectStoreOf(target.backend);
  return RECAPTCHA_CONFIGS.has(store);
}
