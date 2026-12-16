/** Runtime shape check for wire-carried `IdentityInput` values (browser-safe). */
function isIdentityRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validate a serialized `IdentityInput` carried on `method-call` / `method` messages. */
export function isIdentityInput(value: unknown): boolean {
  if (!isIdentityRecord(value)) return false;
  switch (value.mode) {
    case 'admin':
    case 'anonymous':
    case 'default':
      return true;
    case 'uid': {
      const hasUid = typeof value.uid === 'string' && value.uid.length > 0;
      const validTenant = value.tenant === undefined || typeof value.tenant === 'string';
      const validClaims = value.claims === undefined || isIdentityRecord(value.claims);
      return hasUid && validTenant && validClaims;
    }
    default:
      return false;
  }
}
