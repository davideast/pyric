/**
 * Update-argument parsing for the served client: Web SDK validation and
 * segment-vector field paths, without loading the sandbox engine.
 */
export {
  canonicalFieldPath,
  fieldPathArgumentSegments,
  fieldPathKey,
  fieldPathKeySegments,
  normalizeMergeFields,
  parseUpdateArguments,
  parseWebFieldPathArgument,
  parseWebMergeFields,
  validateSetWriteData,
  type UpdateField,
  type WriteValidationOptions,
} from '../sandbox/update-fields.js';
