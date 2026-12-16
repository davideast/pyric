/** Public modular Auth composition. Implementations live in API-family files. */

export type {
  Auth,
  AppAuth,
  AuthFlowRequest,
  AuthFlowResolver,
  AuthObserver,
  IdTokenResult,
  Persistence,
  Unsubscribe,
  User,
  UserCredential,
  UserInfo,
} from './types.js';
export type {
  AuthError,
  AuthSettings,
  CompleteFn,
  Config,
  CustomParameters,
  Dependencies,
  EmulatorConfig,
  ErrorFn,
  NextFn,
  NextOrObserver,
  OAuthCredentialOptions,
  ParsedToken,
  PopupRedirectResolver,
  ReactNativeAsyncStorage,
  UserMetadata,
  UserProfile,
} from './types-core.js';
export type {
  ApplicationVerifier,
  ConfirmationResult,
  MultiFactorAssertion,
  MultiFactorError,
  MultiFactorInfo,
  MultiFactorResolver,
  MultiFactorSession,
  MultiFactorUser,
  PhoneInfoOptions,
  PhoneMultiFactorAssertion,
  PhoneMultiFactorEnrollInfoOptions,
  PhoneMultiFactorInfo,
  PhoneMultiFactorSignInInfoOptions,
  PhoneSingleFactorInfoOptions,
  RecaptchaParameters,
  TotpMultiFactorAssertion,
  TotpMultiFactorInfo,
} from './types-mfa.js';
export { TARGET_SYMBOL } from './types.js';
export type { AuthProvider } from './providers.js';
export type {
  AuthUserRecord,
  CreateUserRequest,
  MintSessionRequest,
  MintedSession,
  ProviderUserInfo,
  SeedUser,
  SignInIdentitySpec,
  UpdateUserRequest,
} from './sandbox-backend.js';
export type { AuthMailResolver, OutboundAuthMail } from './sandbox-auth-flow.js';
export type { AvatarMint, AvatarMintInput } from './sandbox/default-avatar.js';

export {
  EmailAuthProvider,
  FacebookAuthProvider,
  GithubAuthProvider,
  GoogleAuthProvider,
  OAuthProvider,
  SAMLAuthProvider,
  TwitterAuthProvider,
  FEDERATED_PROVIDER_IDS,
  type FederatedProviderId,
} from './providers.js';
export {
  AuthCredential,
  EmailAuthCredential,
  OAuthCredential,
  PhoneAuthCredential,
  getAdditionalUserInfo,
  type AdditionalUserInfo,
} from './credentials.js';
export { PhoneAuthProvider, signInWithPhoneNumber } from './phone.js';
export { initializeRecaptchaConfig, RecaptchaVerifier } from './recaptcha.js';
export {
  ActionCodeOperation,
  AuthErrorCodes,
  OperationType,
  ProviderId,
  SignInMethod,
} from './enums.js';
export {
  browserCookiePersistence,
  browserLocalPersistence,
  browserPopupRedirectResolver,
  browserSessionPersistence,
  debugErrorMap,
  indexedDBLocalPersistence,
  inMemoryPersistence,
  prodErrorMap,
  type AuthErrorMap,
} from './config-tokens.js';
export { ActionCodeURL, parseActionCodeURL } from './action-code-url.js';
export {
  applyActionCode,
  checkActionCode,
  confirmPasswordReset,
  sendEmailVerification,
  sendPasswordResetEmail,
  verifyBeforeUpdateEmail,
  verifyPasswordResetCode,
  type ActionCodeInfo,
  type ActionCodeSettings,
} from './action-codes.js';
export {
  isSignInWithEmailLink,
  sendSignInLinkToEmail,
  signInWithEmailLink,
} from './email-link.js';
export { linkWithCredential, linkWithPopup, linkWithRedirect, unlink } from './linking.js';
export {
  reauthenticateWithCredential,
  reauthenticateWithPopup,
  reauthenticateWithRedirect,
} from './reauth.js';
export { revokeAccessToken, signInWithCustomToken } from './tokens.js';
export { validatePassword, type PasswordPolicy, type PasswordValidationStatus } from './password-policy.js';

export { connectAuthEmulator, getAuth, initializeAuth } from './instances.js';
export {
  createUserWithEmailAndPassword,
  getRedirectResult,
  setPersistence,
  signInAnonymously,
  signInWithCredential,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  signOut,
} from './sign-in.js';
export {
  beforeAuthStateChanged,
  deleteUser,
  getIdToken,
  getIdTokenResult,
  onAuthStateChanged,
  onIdTokenChanged,
  reload,
  updateCurrentUser,
  updateEmail,
  updatePassword,
  updateProfile,
  useDeviceLanguage,
} from './user-lifecycle.js';
export { getMultiFactorResolver, multiFactor } from './mfa.js';
export {
  PhoneMultiFactorGenerator,
  linkWithPhoneNumber,
  reauthenticateWithPhoneNumber,
} from './phone-mfa.js';
export { TotpMultiFactorGenerator, TotpSecret } from './totp.js';
export { sandbox } from './sandbox/driver.js';
export type { AuthLens } from '../sandbox/types/operation.js';
export { getAuthLens, onAuthLensChanged, switchAuthLens } from '../sandbox/internal/auth-lens.js';
