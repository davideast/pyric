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
  type UpdateField,
} from '../sandbox/update-fields.js';
