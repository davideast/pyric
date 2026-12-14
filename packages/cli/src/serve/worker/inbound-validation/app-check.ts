import { MAX_CONSUMED_TOKEN_ID_LENGTH } from 'pyric/sandbox/internal';
import {
  requireOptionalBoolean,
  requireOptionalString,
  requireShape,
  requireString,
} from './fields.js';

export type AppCheckMethod =
  | 'appCheck.getToken'
  | 'appCheck.getLimitedUseToken'
  | 'appCheck.consumeToken';

const MAX_PROVIDER_SLUG_LENGTH = 128;

function requireOptionalProvider(value: unknown): void {
  requireOptionalString(value, 'provider');
  if (typeof value === 'string') {
    const hasBoundedLength = value.length <= MAX_PROVIDER_SLUG_LENGTH;
    requireShape(hasBoundedLength, 'provider');
  }
}

/** Validates inbound `appCheck.*` worker operation arguments. */
export function assertAppCheckArguments(
  method: AppCheckMethod,
  message: Record<string, unknown>,
): void {
  switch (method) {
    case 'appCheck.getToken':
      requireOptionalString(message.appId, 'appId');
      requireOptionalString(message.projectId, 'projectId');
      requireOptionalProvider(message.provider);
      requireOptionalBoolean(message.forceRefresh, 'forceRefresh');
      return;
    case 'appCheck.getLimitedUseToken':
      requireOptionalString(message.appId, 'appId');
      requireOptionalString(message.projectId, 'projectId');
      requireOptionalProvider(message.provider);
      return;
    case 'appCheck.consumeToken': {
      requireString(message.tokenId, 'tokenId');
      const tokenId = message.tokenId as string;
      const hasBoundedLength = tokenId.length > 0 && tokenId.length <= MAX_CONSUMED_TOKEN_ID_LENGTH;
      requireShape(hasBoundedLength, 'tokenId');
      return;
    }
  }
}
