/**
 * Advisories `npm audit --json` reports in a fresh install that are known
 * upstream and unreachable from the app, keyed by GitHub advisory id. The
 * fresh-install audit gate allows only advisories listed here (reporting them
 * as allowed with their reason); any other high or critical advisory fails the
 * run. Each reason says where the package comes from and why the vulnerable
 * code does not run; an entry leaves this table when the advisory stops
 * appearing or a fixed release becomes installable.
 */
export const UPSTREAM_ADVISORIES: Readonly<Record<string, string>> = {
  // @firebase/firestore in firebase@13.4.0 declares @grpc/grpc-js ~1.9.0, and the 1.9 line has no fixed release (#2120).
  // firebase@13.5.0 (@firebase/firestore@4.21.0) upgraded to @grpc/grpc-js ~1.14.7, clearing the advisory for ~13.5.0
  // templates; keep this entry until create-pyric@exp publishes with ~13.5.0 because fresh-install.yml installs @exp.
  'GHSA-m9gg-hp2v-232j':
    '@grpc/grpc-js comes from the app\'s own firebase; the bug is in grpc server auth, and Firestore uses grpc-js only as a client in its Node build',
};
