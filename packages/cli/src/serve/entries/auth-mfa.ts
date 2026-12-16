import * as ipAuth from 'pyric/auth';
import * as workerMfa from '../worker/client/auth-mfa.js';
import { useWorker } from './worker-runtime.js';

export const multiFactor = (
  useWorker ? workerMfa.multiFactor : ipAuth.multiFactor
) as unknown as typeof ipAuth.multiFactor;

export const getMultiFactorResolver = (
  useWorker ? workerMfa.getMultiFactorResolver : ipAuth.getMultiFactorResolver
) as unknown as typeof ipAuth.getMultiFactorResolver;

export const TotpMultiFactorGenerator = (
  useWorker ? workerMfa.TotpMultiFactorGenerator : ipAuth.TotpMultiFactorGenerator
) as unknown as typeof ipAuth.TotpMultiFactorGenerator;

export const PhoneMultiFactorGenerator = (
  useWorker ? workerMfa.PhoneMultiFactorGenerator : ipAuth.PhoneMultiFactorGenerator
) as unknown as typeof ipAuth.PhoneMultiFactorGenerator;

export const TotpSecret = (
  useWorker ? workerMfa.TotpSecret : ipAuth.TotpSecret
) as unknown as typeof ipAuth.TotpSecret;
