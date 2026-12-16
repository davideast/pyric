import type { IdentityInput } from '../../../bridge/surface/identity.js';

/** Agent method-record call forwarded by the bridge peer to the worker (ADR-0020 option A). */
export interface MethodMessage {
  t: 'method';
  id: string;
  key: string;
  args: Record<string, unknown>;
  allowProduction: boolean;
  identity?: IdentityInput;
}
