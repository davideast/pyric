/**
 * Core execution coordinator for the Next.js `withPyric` configuration wrapper.
 */
import type { NextConfig, NextConfigFunction, NextConfigObject, PyricNextOptions } from './types.js';
import { enforceSandboxGuard, isProductionPassthrough } from './guard.js';

function isFunctionConfig(config: NextConfig): config is NextConfigFunction {
  return typeof config === 'function';
}

async function applyPyricEnhancements(
  config: NextConfigObject,
  options?: PyricNextOptions,
): Promise<NextConfigObject> {
  const [
    { augmentServerExternalPackages },
    { augmentWebpackConfig },
    { augmentTurbopackConfig },
    { augmentDevRewrites },
    { augmentRuntimeEnv },
    { resolveFunctionsGateway },
  ] = await Promise.all([
    import('./server-external-packages.js'),
    import('./webpack-config.js'),
    import('./turbopack-config.js'),
    import('./dev-rewrites.js'),
    import('./runtime-env.js'),
    import('./functions-target.js'),
  ]);
  let enhancedConfig = augmentServerExternalPackages(config);
  enhancedConfig = augmentWebpackConfig(enhancedConfig);
  enhancedConfig = augmentTurbopackConfig(enhancedConfig);
  const functionsGateway = resolveFunctionsGateway(options);
  enhancedConfig = augmentDevRewrites(enhancedConfig, options, functionsGateway);
  enhancedConfig = augmentRuntimeEnv(enhancedConfig, options, functionsGateway);
  return enhancedConfig;
}

/**
 * Higher-order configuration wrapper for Next.js (`next.config.js` or `next.config.mjs`).
 *
 * During the development server phase (`pyric sandbox -- next dev`):
 *   - Applies Webpack and Turbopack alias mappings to swap `firebase/*` imports
 *     for Pyric local sandbox mirrors on client components.
 *   - Adds `firebase`, `firebase-admin`, every installed `@firebase/*` package and
 *     every name a Firebase SDK is installed under (an npm alias such as
 *     `"admin": "npm:firebase-admin@13"`) to `serverExternalPackages`, so Server
 *     Components and API routes leave them to Node and `@pyric/cli/register`.
 *     It finds them in the `node_modules` folders above `process.cwd()`, and
 *     warns when that directory has no `next.config.*`.
 *   - Configures dev-time rewrites (`/__pyric/*`) to proxy socket and bridge traffic
 *     to the local Pyric server without CORS errors.
 *   - Enforces a bundler safety interlock (guard) to prevent accidental connections to
 *     production databases when `PYRIC_SANDBOX` is inactive.
 *
 * In the production build, export and production server phases (without
 * `PYRIC_SANDBOX_FORCE=1`):
 *   - Returns the user's configuration unchanged, leaving standard builds untouched.
 *
 * The result is always a configuration function, because the decision depends on
 * the phase Next passes in rather than on NODE_ENV.
 */
export function withPyric(config: NextConfig = {}, options?: PyricNextOptions): NextConfigFunction {
  return async (phase, defaults) => {
    if (isProductionPassthrough(phase)) {
      return isFunctionConfig(config) ? await config(phase, defaults) : config;
    }

    enforceSandboxGuard(options);
    const [
      { installRemotePeerMark },
      { enforceNoEdgeRuntime },
      { projectDirWarning },
    ] = await Promise.all([
      import('../register/remote-peer-mark.js'),
      import('./edge-runtime.js'),
      import('./server-external-packages.js'),
    ]);
    // The rewrite below forwards to the host, also when the preload is absent.
    installRemotePeerMark();
    enforceNoEdgeRuntime(process.cwd());
    const warning = projectDirWarning(process.cwd());
    if (warning !== null) {
      console.warn(warning);
    }

    const resolvedConfig = isFunctionConfig(config) ? await config(phase, defaults) : config;
    return await applyPyricEnhancements(resolvedConfig, options);
  };
}
