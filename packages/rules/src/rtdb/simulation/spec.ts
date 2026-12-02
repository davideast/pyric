import { z } from 'zod';
export { simulationQueryProblem } from './spec-runtime.js';
export type {
  RtdbRuleEvaluation,
  SimulateErrorCodeValue,
  SimulateResult,
  SimulateRtdbOptions,
  SimulationAuthInput,
  SimulationInput,
  SimulationMockData,
  SimulationQuery,
  SimulationQueryScalar,
  SimulationResult,
} from './spec-runtime.js';

const SimulationQuerySchema = z.object({
  orderByChild: z.string().nullable().optional(),
  orderByKey: z.boolean().nullable().optional(),
  orderByValue: z.boolean().nullable().optional(),
  orderByPriority: z.boolean().nullable().optional(),
  equalTo: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
  limitToFirst: z.number().nullable().optional(),
  limitToLast: z.number().nullable().optional(),
  startAt: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
  endAt: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
});

const SimulationMockDataSchema = z.union([
  z.record(z.string(), z.unknown()),
  z.array(z.unknown()),
  z.string(),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);

export const SimulationInputSchema = z.object({
  operation: z.enum(['read', 'write', 'validate']),
  path: z.string().min(1).startsWith('/'),
  auth: z.union([
    z.looseObject({
      uid: z.string(),
      tenant: z.string().optional(),
      token: z.record(z.string(), z.unknown()).optional(),
    }),
    z.null(),
  ]),
  mockData: SimulationMockDataSchema,
  newData: z.unknown().optional(),
  updates: z
    .array(z.object({ path: z.string().min(1).startsWith('/'), value: z.unknown() }))
    .optional(),
  query: SimulationQuerySchema.optional(),
  now: z.number().optional(),
});

export const SimulateErrorCode = z.enum([
  'INVALID_INPUT',
  'NO_MATCHING_RULE',
  'EVALUATION_ERROR',
]);

export const RtdbRuleEvaluationSchema = z.object({
  path: z.string(),
  kind: z.enum(['read', 'write', 'validate']),
  conditionText: z.string(),
  verdict: z.enum(['ALLOW', 'DENY', 'ERROR', 'UNSUPPORTED']),
  message: z.string().optional(),
  pathVariableBindings: z.record(z.string(), z.string()),
  instance: z.string().optional(),
});

export const SimulationResultSchema = z.object({
  allowed: z.boolean(),
  unsupported: z.boolean().optional(),
  matchedPath: z.string(),
  matchedRule: z.string(),
  reason: z.string(),
  pathVariableBindings: z.record(z.string(), z.string()),
  trace: z.array(RtdbRuleEvaluationSchema),
});
