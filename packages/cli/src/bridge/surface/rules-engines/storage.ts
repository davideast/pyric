/** The Cloud Storage rules engine behind the `rules` tool. */
import { evaluateStorageRules, ref } from 'pyric/storage';
import type { StorageReference, StorageRequestMethod } from 'pyric/storage';
import {
  compileStorageRules,
  getStorageCrossServiceIam,
  getStorageService,
  bindRulesBucket,
  replaceStorageRules,
  resourceFromStored,
  rulesBucketName,
  storageBucketsWithRules,
  targetOf,
  storageFirestoreLookup,
  type StoredMetadata,
} from 'pyric/storage/internal';
import { asSentence } from 'pyric/sandbox/internal';
import { lint as lintRules, type RuleIssue } from 'pyric/rules';
import { describeCompileLimitViolations, sourceCompileLimitViolations } from 'pyric/rules/internal';
import { operationFailure } from '../context.js';
import { requestInstant } from '../request-instant.js';
import { storageFor } from '../service-handles.js';
import { onBucket, parseStorageBucket, selectedStorageBucket } from '../storage-bucket.js';
import { activeStorageRules, storageForBucket } from '../storage-rules.js';
import type { OperationResult, SurfaceContext } from '../types.js';
import { markLintFindings } from '../rules-verdict.js';
import { simulatedRequestResource } from './storage-request-resource.js';
import type { RulesEngine, RulesSourceProblem } from './types.js';

/**
 * Why a `set` on the default bucket was refused: buckets hold rules by name
 * and the host does not yet know which of them is the default bucket.
 */
const DEFAULT_BUCKET_NAME_UNKNOWN = {
  code: 'default-bucket-name-unknown',
  summary: "Load the app's page first, so the host knows which bucket the default Storage rules belong to.",
} as const;

/**
 * Where a `set` on the default bucket installs: under the default bucket's
 * name when rules are deployed to it by name, as a served project whose
 * `firebase.json` names its bucket deploys them, since that entry is the
 * one the bucket enforces (#1313). Otherwise the default bucket's own rules.
 * `null` when buckets hold rules by name and the default bucket's name is
 * unknown, since an install there could land on an entry nothing enforces.
 */
function defaultBucketDeploy(ctx: SurfaceContext): { bucket?: string } | null {
  const byName = storageBucketsWithRules(ctx.sandbox);
  const nameUnknown = byName.length > 0 && ctx.storageBucketName?.() === undefined;
  if (nameUnknown) return null;
  const target = targetOf(storageFor(ctx));
  const name = rulesBucketName(target.bucket, target.bucketName);
  return byName.includes(name) ? { bucket: name } : {};
}

/** What a call has to do when it named no source and the sandbox holds none. */
const NO_RULES_LOADED =
  "No storage rules were supplied and none are loaded in the sandbox. Pass rules, or call rules.set with service 'storage' first.";

/** What a call naming a bucket has to do when that bucket has no rules deployed. */
function noBucketRules(bucket: string): string {
  return `No storage rules were supplied and none are deployed to bucket "${bucket}". Pass rules, or deploy rules to that bucket in firebase.json.`;
}

/** The identity a simulation runs as, in the shape the rules evaluator takes. */
function identityFor(
  ctx: SurfaceContext,
  uid: string | undefined,
): { uid: string; token: Record<string, unknown> } | null {
  if (uid !== undefined) {
    const projected = ctx.identity.projectionFor(uid);
    return { uid: projected.uid, token: projected.token };
  }
  const held = ctx.identity.authState();
  if (held === null) return null;
  return { uid: held.uid, token: held.token ?? {} };
}

const STORAGE_COMPILE_PREFIX = /^Storage rules do not compile: /;

/**
 * Why `compileStorageRules` refused a source: production's compile rejections
 * when the source parses and breaks a compile limit, otherwise the failure it
 * threw.
 */
function sourceProblem(source: string, error: unknown): RulesSourceProblem {
  const message = error instanceof Error ? error.message : String(error);
  if (STORAGE_COMPILE_PREFIX.test(message)) {
    return {
      body: asSentence(`rules did not compile: ${message.replace(STORAGE_COMPILE_PREFIX, '')}`),
      fix: "Bring the ruleset within production's compile limits, then call rules.set with service 'storage'.",
    };
  }
  const violations = sourceCompileLimitViolations(source);
  if (violations.length > 0) {
    return {
      body: `rules did not compile: ${describeCompileLimitViolations(violations)}`,
      fix: "Bring the ruleset within production's compile limits, then call rules.set with service 'storage'.",
    };
  }
  return {
    body: asSentence(`rules did not parse: ${message}`),
    fix: "Fix the syntax, then call rules.set with service 'storage'.",
  };
}

/** One finding as a line: its code, where it is, and what it says. */
function findingLine(issue: RuleIssue): string {
  const where = issue.path === undefined ? '' : ` at ${issue.path}`;
  return `${issue.code}${where}: ${issue.message}`;
}

/**
 * A compiled source's lint result. An error-severity finding fails the lint,
 * as a security hole or a construct production reads differently is a reason
 * not to deploy; warnings alone pass, and are listed.
 */
function lintResult(issues: RuleIssue[]): OperationResult {
  const errors = issues.filter((issue) => issue.severity === 'error');
  const warnings = issues.filter((issue) => issue.severity !== 'error');
  const warningNote =
    warnings.length === 0 ? '' : ` Warnings: ${warnings.map((issue) => issue.code).join(', ')}.`;
  const data = { errors: errors.map(findingLine), issues };
  if (errors.length > 0) {
    return markLintFindings({
      ok: false,
      summary: `Storage rules lint found ${errors.length} error(s). ${errors.map(findingLine).join(' ')}${warningNote}`,
      data,
    });
  }
  return { ok: true, summary: `Storage rules compiled with no lint errors.${warningNote}`, data };
}

export const STORAGE_RULES: RulesEngine = {
  requestMethods: ['get', 'list', 'create', 'update', 'delete', 'read', 'write'],

  compileFailure(source): RulesSourceProblem | null {
    try {
      compileStorageRules(source);
      return null;
    } catch (error) {
      return sourceProblem(source, error);
    }
  },

  async lint(ctx, rules, bucket) {
    let selector: string | undefined;
    if (bucket !== undefined) {
      try {
        selector = selectedStorageBucket(ctx, bucket);
      } catch (error) {
        return operationFailure(error instanceof Error ? error.message : String(error));
      }
    }
    const source = rules ?? activeStorageRules(ctx, bucket);
    if (source === null) {
      return operationFailure(selector === undefined ? NO_RULES_LOADED : noBucketRules(selector));
    }
    // The shared linter is what `lint()` from `pyric/rules` runs, so both
    // report the same findings for one source.
    const issues = lintRules(source);
    try {
      compileStorageRules(source);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return markLintFindings({
        ok: false,
        summary: onBucket(`${message} ${sourceProblem(source, error).fix}`, selector),
        data: { errors: [message], issues },
      });
    }
    const result = lintResult(issues);
    return { ...result, summary: onBucket(result.summary, selector) };
  },

  async simulate(ctx, request) {
    let selector: string | undefined;
    if (request.bucket !== undefined) {
      try {
        selector = selectedStorageBucket(ctx, request.bucket);
      } catch (error) {
        return operationFailure(error instanceof Error ? error.message : String(error));
      }
    }
    const source = request.rules ?? activeStorageRules(ctx, request.bucket);
    if (source === null) {
      return operationFailure(selector === undefined ? NO_RULES_LOADED : noBucketRules(selector));
    }

    let parsed;
    try {
      parsed = compileStorageRules(source).rules;
    } catch (error) {
      return operationFailure(error instanceof Error ? error.message : String(error));
    }

    // A named bucket is simulated on its own handle, so the stored object,
    // `{bucket}` and the match path are that bucket's (#1313).
    const object = ref(storageForBucket(ctx, request.bucket), request.path);
    const target = targetOf(object.storage);
    const service = await getStorageService(object.storage);
    let existing: StoredMetadata | undefined;
    if (object.fullPath !== '') {
      existing = await service.backend.getMetadata(object.fullPath, target.bucket);
    }
    const built = simulatedRequestResource(object, request.operation, request.data, existing);
    if (!built.ok) {
      return operationFailure(`${request.operation} ${request.path}: ${built.reason}`);
    }
    const requestResource = built.resource;
    // Rules see the bucket under the name the app knows it by, as the live
    // planes bind it (ST-H2-4).
    const input = bindRulesBucket(
      {
        request: {
          auth: identityFor(ctx, request.uid),
          method: request.operation as StorageRequestMethod,
          path: object.fullPath,
          ...(requestResource !== undefined ? { resource: requestResource } : {}),
        },
        resource: resourceFromStored(existing),
      },
      target.bucket,
      rulesBucketName(target.bucket, target.bucketName),
    );
    const evaluated = evaluateStorageRules(
      parsed,
      input,
      new Date(requestInstant(ctx, request.requestTime)),
      // A rule reaching into Firestore is answered here the way the
      // enforcement path answers it, under the posture the sandbox is in, so a
      // simulation predicts the operation rather than a neighbouring one.
      storageFirestoreLookup(ctx.sandbox, getStorageCrossServiceIam(ctx.sandbox)),
    );
    return {
      ok: true,
      summary: `${request.operation} ${request.path}: ${evaluated.allowed ? 'ALLOW' : 'DENY'}`,
      data: { allowed: evaluated.allowed, reasons: evaluated.reasons },
    };
  },

  async install(ctx, rules, bucket) {
    let parsedBucket: string | undefined;
    if (bucket !== undefined) {
      try {
        parsedBucket = parseStorageBucket(bucket);
      } catch (error) {
        return operationFailure(error instanceof Error ? error.message : String(error));
      }
    }
    const defaultName = ctx.storageBucketName?.();
    const normalizedDefault =
      defaultName !== undefined && defaultName !== '' ? rulesBucketName('', defaultName) : undefined;
    const isDefaultTarget =
      parsedBucket === undefined ||
      (normalizedDefault !== undefined && parsedBucket === normalizedDefault);
    const deploy = isDefaultTarget ? defaultBucketDeploy(ctx) : { bucket: parsedBucket };
    if (deploy === null) {
      return operationFailure(DEFAULT_BUCKET_NAME_UNKNOWN.summary, { code: DEFAULT_BUCKET_NAME_UNKNOWN.code });
    }
    try {
      await replaceStorageRules(ctx.sandbox, rules, deploy);
    } catch (error) {
      const problem = sourceProblem(rules, error);
      return operationFailure(`Storage ${problem.body} ${problem.fix}`);
    }
    return { ok: true, summary: onBucket('Storage rules installed.', isDefaultTarget ? undefined : parsedBucket) };
  },
};
