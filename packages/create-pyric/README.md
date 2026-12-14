# create-pyric

Scaffold a Pyric app. Used by:

```bash
npm create pyric@latest [dir]
```

Default template is **web**: a Vite app wired to `@pyric/cli/vite`. Then:

```bash
cd <dir>   # if you passed a directory
npm install
npm run dev
```

Use `--template nextjs` for a Next.js App Router starter wired with `withPyric`,
or `--template chat` for the full React/Firebase/AI reference app. The default
remains the smaller Vite starter.

Flags: `--template web|node|static|chat|nextjs`, `--name`, `--force`, `--json`.

The directory is the optional positional argument; omit it to scaffold in the current working directory. `--name` only sets the package name.

## Upstream `npm audit` note

Templates pin `firebase@~13.5.0` and `firebase-admin@~14.6.0`, which resolve `@grpc/grpc-js@~1.14.7` (via `@firebase/firestore@4.21.0`) and report zero vulnerabilities in `npm audit`. Earlier releases pinned to `firebase@~13.4.0` pulled `@grpc/grpc-js@~1.9.0` (`GHSA-m9gg-hp2v-232j`, a gRPC server-auth advisory unreachable from Firestore's client-only Node usage); the nightly fresh-install gate tracks that allowlist in `scripts/ci/upstream-advisories.ts` until published `@exp` packages ship with `~13.5.0` and fails on any other high or critical advisory.
