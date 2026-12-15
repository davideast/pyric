import { unsupportedServedApi } from './call.js';

export const beforeAuthStateChanged = unsupportedServedApi('auth', 'beforeAuthStateChanged');

export const PhoneMultiFactorGenerator = unsupportedServedApi('auth', 'PhoneMultiFactorGenerator');
export const TotpMultiFactorGenerator = unsupportedServedApi('auth', 'TotpMultiFactorGenerator');
export const TotpSecret = unsupportedServedApi('auth', 'TotpSecret');
export const fetchSignInMethodsForEmail = unsupportedServedApi('auth', 'fetchSignInMethodsForEmail');
export const getMultiFactorResolver = unsupportedServedApi('auth', 'getMultiFactorResolver');
export const initializeRecaptchaConfig = unsupportedServedApi('auth', 'initializeRecaptchaConfig');
export const linkWithPhoneNumber = unsupportedServedApi('auth', 'linkWithPhoneNumber');
export const multiFactor = unsupportedServedApi('auth', 'multiFactor');
export const reauthenticateWithPhoneNumber = unsupportedServedApi('auth', 'reauthenticateWithPhoneNumber');
export const revokeAccessToken = unsupportedServedApi('auth', 'revokeAccessToken');
export const updatePhoneNumber = unsupportedServedApi('auth', 'updatePhoneNumber');
export const validatePassword = unsupportedServedApi('auth', 'validatePassword');
