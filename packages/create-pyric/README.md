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

## Known upstream `npm audit` advisory

A fresh install of any template reports one high-severity advisory through the app's pinned `firebase` SDK:

- `@grpc/grpc-js` `GHSA-m9gg-hp2v-232j` — `@firebase/firestore` in `firebase@~13.4.0` declares `@grpc/grpc-js@~1.9.0`, and the 1.9 line has no fixed release. The vulnerability is in gRPC server authentication; Firestore uses grpc-js only as a client in its Node build and template apps do not expose a gRPC server, so it is not reachable from scaffolded apps. The nightly fresh-install gate tracks this in `scripts/ci/upstream-advisories.ts` and fails on any other high or critical advisory.
