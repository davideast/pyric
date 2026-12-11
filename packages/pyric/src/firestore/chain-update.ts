/**
 * Modular `update` arguments handed to the chainable adapter.
 *
 * The modular surface parses its arguments with the Web SDK's rules, then
 * calls the chain's Admin-shaped `update` in the field-and-value form, so
 * each field path reaches the engine as a segment vector and never passes
 * through a dot-separated string.
 */
import {
  FieldPath as ChainFieldPath,
  type DocumentData,
} from 'pyric/sandbox/admin-firestore';
import { shouldIgnoreUndefinedForHandle } from './init-settings.js';
import { markUserWriteValue } from './sandbox/unescaped-map.js';
import { parseUpdateArguments, type UpdateField, type WriteValidationOptions } from './sandbox/update-fields.js';
import { firestoreForTarget, type Target } from './state.js';

export type ChainUpdateArguments = [DocumentData | ChainFieldPath, ...unknown[]];

export function validationOptionsForTarget(target: Target): WriteValidationOptions {
  return {
    allowInt64: target.adminBypass === true,
    allowReservedKeys: target.adminBypass === true || target.allowReservedKeys === true,
    ignoreUndefinedProperties: shouldIgnoreUndefinedForHandle(firestoreForTarget(target)),
  };
}

/** Build chain update arguments from already-parsed, already-marked update fields. */
export function chainUpdateFromMarkedFields(fields: readonly UpdateField[]): ChainUpdateArguments {
  // An empty data object still requires the document to exist.
  if (fields.length === 0) return [{}];
  const args: unknown[] = [];
  for (const field of fields) {
    args.push(new ChainFieldPath(...field.path), field.value);
  }
  return args as ChainUpdateArguments;
}

/** Parse a modular `update` call after its reference into chain arguments. */
export function parseChainUpdate(
  methodName: string,
  documentPath: string,
  dataOrField: unknown,
  rest: readonly unknown[],
  options?: WriteValidationOptions,
): ChainUpdateArguments {
  const fields = parseUpdateArguments(methodName, documentPath, dataOrField, rest, options)
    .map((field) => ({ path: field.path, value: markUserWriteValue(field.value) }));
  return chainUpdateFromMarkedFields(fields);
}
