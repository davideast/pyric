import { pyric } from "@pyric/cli/vite";

function ssrAppCheckRoutes() {
  return {
    name: "ssr-app-check-routes",
    configureServer(server) {
      const load = (runner, path) =>
        runner === "environment" && server.environments?.ssr?.runner
          ? server.environments.ssr.runner.import(path)
          : server.ssrLoadModule(path);

      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        if (url.pathname === "/api/stand-in-status") {
          const record = globalThis[Symbol.for("pyric.scenario.jwksStandIn")] ?? {
            served: [],
            refused: [],
            loadedUrls: [],
          };
          const realAdminLoaded = record.loadedUrls.some((entry) =>
            /\/node_modules\/firebase-admin\//.test(entry),
          );
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              served: record.served,
              refused: record.refused,
              realAdminLoaded,
            }),
          );
          return;
        }

        if (url.pathname === "/api/verify-app-check") {
          try {
            const runner = url.searchParams.get("runner");
            const consume = url.searchParams.get("consume") === "1";
            const token = String(req.headers["x-firebase-appcheck"] ?? "");
            const mod = await load(runner, "/src/ssr-verify.js");
            const result = await mod.verifyHeaderToken(token, consume);
            res.statusCode = result.ok ? 200 : 401;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(result));
          } catch (error) {
            res.statusCode = 500;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ ok: false, error: String(error?.stack ?? error) }));
          }
          return;
        }

        if (url.pathname === "/api/verify-sandbox-token") {
          try {
            const appId = url.searchParams.get("appId") ?? "";
            const mod = await load(url.searchParams.get("runner"), "/src/ssr-verify.js");
            const result = await mod.verifySandboxTokens(appId);
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(result));
          } catch (error) {
            res.statusCode = 500;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ ok: false, error: String(error?.stack ?? error) }));
          }
          return;
        }

        return next();
      });
    },
  };
}

export default {
  plugins: [pyric({ hosted: true }), ssrAppCheckRoutes()],
};
