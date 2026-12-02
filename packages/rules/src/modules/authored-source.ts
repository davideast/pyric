/**
 * Minimal authored-source helpers shared by the Firestore simulator and the
 * browser module resolver without pulling in the inlined stdlib `.rules` bundle.
 */
import type { ImportDecl } from '../grammar/FirestoreAST.js';

export const AUTHORED_ROOT_SOURCE_FILE = '__authored_root__.rules';

export function findModuleErrorImportLine(
  imports: readonly ImportDecl[] | undefined,
  errorMessage: string,
  fallbackLine = 1,
): number {
  if (!imports || imports.length === 0) return fallbackLine;
  const byModule = imports.find((imp) => errorMessage.includes(`'${imp.module}'`));
  if (byModule?.loc?.line !== undefined) return byModule.loc.line;
  const byFn = imports.find((imp) =>
    imp.functions.some((fn: string) => errorMessage.includes(`'${fn}'`)),
  );
  if (byFn?.loc?.line !== undefined) return byFn.loc.line;
  return imports[0]?.loc?.line ?? fallbackLine;
}
