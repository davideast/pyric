/**
 * `setDoc` / batch / transaction / `addDoc` payload conversion and merge-mask
 * capture for worker `firestore-writes.ts`. Extracted so per-file budgets stay
 * under cap while validation remains synchronous and un-RPC'd.
 */
import { shouldIgnoreUndefinedForHandle } from 'pyric/firestore/internal';
import {
  fieldPathKey,
  parseWebMergeFields,
  validateSetWriteData,
} from 'pyric/firestore/internal/update-fields';
import type {
  DocumentData,
  FieldPath,
  FirestoreDataConverter,
  PartialWithFieldValue,
  WithFieldValue,
} from 'pyric/firestore';
import type { CollRefHandle, DocRefHandle } from './handles.js';
import { ownerOfWorkerHandle } from './firestore-lifecycle.js';

export interface ClientSetOptions {
  merge?: boolean;
  mergeFields?: readonly (string | FieldPath)[];
}

export function captureSetOptions(
  methodName: string,
  targetPath: string,
  options: ClientSetOptions | undefined,
): { merge?: boolean; mergeFields?: string[] } | undefined {
  if (options === undefined) return undefined;
  if (options.merge === true) return { merge: true };
  const captured: { merge?: boolean; mergeFields?: string[] } = {};
  if (options.merge !== undefined) captured.merge = options.merge;
  if (options.mergeFields !== undefined) {
    captured.mergeFields = parseWebMergeFields(methodName, targetPath, options.mergeFields).map(fieldPathKey);
  }
  return captured;
}

/** Convert models before encoding; update payloads bypass model converters. */
export function convertSetData<T>(
  methodName: string,
  ref: DocRefHandle<unknown> | CollRefHandle<unknown>,
  data: PartialWithFieldValue<T> | WithFieldValue<T>,
  options?: ClientSetOptions,
  targetDocPath?: string,
): DocumentData {
  const converter = ref.converter as FirestoreDataConverter<T> | null;
  let payload: unknown = data;
  if (converter !== null) {
    const usesMergeConverter =
      options !== undefined && (Boolean(options.merge) || options.mergeFields !== undefined);
    if (usesMergeConverter) {
      payload = converter.toFirestore(data, options);
    } else {
      payload = converter.toFirestore(data as WithFieldValue<T>);
    }
  }
  const isMerge = options !== undefined && (options.merge === true || options.mergeFields !== undefined);
  const docPath = targetDocPath ?? ref.descriptor.path;
  return validateSetWriteData(methodName, docPath, payload, {
    isMerge,
    hasConverter: converter !== null,
    ignoreUndefinedProperties: shouldIgnoreUndefinedForHandle(ownerOfWorkerHandle(ref)),
    strictWrappers: true,
    mergeFieldValidation: options?.merge !== true && options?.mergeFields !== undefined
      ? (dropped) => { parseWebMergeFields(methodName, docPath, options.mergeFields!, dropped); }
      : undefined,
  });
}
