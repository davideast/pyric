import { unsupportedServedApi } from './call.js';

export const beforeAuthStateChanged = unsupportedServedApi('auth', 'beforeAuthStateChanged');

export const fetchSignInMethodsForEmail = unsupportedServedApi('auth', 'fetchSignInMethodsForEmail');
export const revokeAccessToken = unsupportedServedApi('auth', 'revokeAccessToken');
export const updatePhoneNumber = unsupportedServedApi('auth', 'updatePhoneNumber');
export const validatePassword = unsupportedServedApi('auth', 'validatePassword');
