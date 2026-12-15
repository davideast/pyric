/**
 * Advisories `npm audit --json` reports in a fresh install that are known
 * upstream and unreachable from the app, keyed by GitHub advisory id. The
 * fresh-install audit gate allows only advisories listed here (reporting them
 * as allowed with their reason); any other high or critical advisory fails the
 * run. Each reason says where the package comes from and why the vulnerable
 * code does not run; an entry leaves this table when the advisory stops
 * appearing or a fixed release becomes installable.
 */
export const UPSTREAM_ADVISORIES: Readonly<Record<string, string>> = {};
