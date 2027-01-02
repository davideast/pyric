import type { Probe } from '../../rigs/types.ts';
import type { ExpectedRestDoubleField } from '../../src/firestore-scoped-rules-probe-guards.ts';

export const STRICT_BOOL_CASE_IDS = [
  'and_int_left',
  'and_str_right',
  'and_null_left',
  'or_int_right',
  'or_zero_left',
  'or_str_left',
  'or_null_right',
  'ternary_int_cond',
  'ternary_zero_cond',
  'ternary_str_cond',
  'ternary_null_cond',
  'and_error_discriminator',
  'or_error_discriminator',
  'ternary_error_discriminator',
  'and_non_bool_absorbed_by_false',
  'or_non_bool_absorbed_by_true',
  'ternary_non_bool_absorbed_by_or_true',
  'bool_control_allow',
] as const;

export const STORED_FLOAT_CASE_IDS = [
  'fractional_is_float',
  'integer_is_float',
  'integer_is_int',
  'nested_fractional_is_float',
  'explicit_whole_double_is_float',
  'explicit_whole_double_is_int',
  'explicit_whole_double_string_and_number',
  'explicit_nested_whole_double_is_float',
  'plain_tagged_map_is_float',
  'plain_tagged_map_is_map',
] as const;

interface ExplicitDoubleSeedSpec {
  readonly relPath: string;
  readonly value: number;
  readonly nested: boolean;
}

export const EXPLICIT_DOUBLE_SEEDS: readonly ExplicitDoubleSeedSpec[] = [
  { relPath: 'float_cases/explicit_whole_double_is_float', value: 2, nested: false },
  { relPath: 'float_cases/explicit_whole_double_is_int', value: 2, nested: false },
  { relPath: 'float_cases/explicit_whole_double_string_and_number', value: 2, nested: false },
  { relPath: 'float_cases/explicit_nested_whole_double_is_float', value: 2, nested: true },
];

export interface RulesStrictBoolFloatCreateSubject {
  readOutcome(relPath: string): Promise<string>;
  setOutcome(
    relPath: string,
    data: Record<string, unknown>,
    options?: { merge: true },
  ): Promise<string>;
}

export function buildStrictBoolFloatCreateRulesBlock(runId: string): string {
  return `      // @pyric/oracle-strict-bool-float-${runId}
      match /__pyric_fs_probe/${runId} {
        match /__ready/{id} {
          allow read, write: if request.auth != null;
        }
        match /bool_cases/and_int_left {
          allow get: if resource.data.intOne && true;
        }
        match /bool_cases/and_str_right {
          allow get: if true && resource.data.strVal;
        }
        match /bool_cases/and_null_left {
          allow get: if resource.data.nullVal && true;
        }
        match /bool_cases/or_int_right {
          allow get: if false || resource.data.intOne;
        }
        match /bool_cases/or_zero_left {
          allow get: if resource.data.intZero || false;
        }
        match /bool_cases/or_str_left {
          allow get: if resource.data.strVal || false;
        }
        match /bool_cases/or_null_right {
          allow get: if false || resource.data.nullVal;
        }
        match /bool_cases/ternary_int_cond {
          allow get: if resource.data.intOne ? true : false;
        }
        match /bool_cases/ternary_zero_cond {
          allow get: if resource.data.intZero ? false : true;
        }
        match /bool_cases/ternary_str_cond {
          allow get: if resource.data.strVal ? true : false;
        }
        match /bool_cases/ternary_null_cond {
          allow get: if resource.data.nullVal ? false : true;
        }
        match /bool_cases/and_error_discriminator {
          allow get: if (resource.data.intOne && true) || !(resource.data.intOne && true);
        }
        match /bool_cases/or_error_discriminator {
          allow get: if (false || resource.data.intOne) || !(false || resource.data.intOne);
        }
        match /bool_cases/ternary_error_discriminator {
          allow get: if (resource.data.intOne ? true : false) || !(resource.data.intOne ? true : false);
        }
        match /bool_cases/and_non_bool_absorbed_by_false {
          allow get: if !(resource.data.intOne && false);
        }
        match /bool_cases/or_non_bool_absorbed_by_true {
          allow get: if resource.data.intOne || true;
        }
        match /bool_cases/ternary_non_bool_absorbed_by_or_true {
          allow get: if (resource.data.intOne ? true : false) || true;
        }
        match /bool_cases/bool_control_allow {
          allow get: if resource.data.boolTrue
            && (resource.data.boolFalse || resource.data.boolTrue)
            && (resource.data.boolTrue ? true : false)
            && (resource.data.boolFalse ? false : true);
        }
        match /float_cases/fractional_is_float {
          allow get: if resource.data.value is float && !(resource.data.value is int);
        }
        match /float_cases/integer_is_float {
          allow get: if resource.data.value is float && !(resource.data.value is int);
        }
        match /float_cases/integer_is_int {
          allow get: if resource.data.value is int && !(resource.data.value is float);
        }
        match /float_cases/nested_fractional_is_float {
          allow get: if resource.data.nested.price is float && !(resource.data.nested.price is int);
        }
        match /float_cases/explicit_whole_double_is_float {
          allow get: if resource.data.value is float && !(resource.data.value is int);
        }
        match /float_cases/explicit_whole_double_is_int {
          allow get: if resource.data.value is int && !(resource.data.value is float);
        }
        match /float_cases/explicit_whole_double_string_and_number {
          allow get: if resource.data.value is number && string(resource.data.value) == '2.0';
        }
        match /float_cases/explicit_nested_whole_double_is_float {
          allow get: if resource.data.nested.price is float && !(resource.data.nested.price is int);
        }
        match /float_cases/plain_tagged_map_is_float {
          allow get: if resource.data.value is float;
        }
        match /float_cases/plain_tagged_map_is_map {
          allow get: if resource.data.value is map
            && !(resource.data.value is float)
            && resource.data.value['__type'] == 'float'
            && resource.data.value.value is float;
        }
        match /float_create_is_float/{id} {
          allow create: if request.resource.data.value is float
            && !(request.resource.data.value is int);
        }
        match /float_create_nested_is_float/{id} {
          allow create: if request.resource.data.nested.price is float
            && !(request.resource.data.nested.price is int);
        }
        match /float_create_tagged_is_map/{id} {
          allow create: if request.resource.data.value is map
            && !(request.resource.data.value is float)
            && request.resource.data.value['__type'] == 'float'
            && request.resource.data.value.value is float;
        }
        match /create_resource_eq_null/{id} {
          allow create: if resource == null;
        }
        match /create_resource_neq_null/{id} {
          allow create: if resource != null;
        }
        match /create_resource_eq_null_discriminator/{id} {
          allow create: if (resource == null) || !(resource == null);
        }
        match /update_resource_eq_null/{id} {
          allow update: if resource == null;
        }
        match /update_resource_neq_null/{id} {
          allow update: if resource != null;
        }
        match /create_resource_data_read/{id} {
          allow create: if resource.data.owner == 'alice';
        }
        match /create_request_resource_match/{id} {
          allow create: if request.resource.data.owner == 'alice'
            && request.resource.data.ratio is float
            && request.resource.data.ratio == 1.5;
        }
        match /write_resource_null_and_incoming/{id} {
          allow write: if resource == null && request.resource.data.owner == 'alice';
        }
      }`;
}

export function seedDataForStrictBoolFloatCreate(): Record<string, Record<string, unknown>> {
  const boolDoc: Record<string, unknown> = {
    intOne: 1,
    intZero: 0,
    strVal: 'yes',
    nullVal: null,
    boolTrue: true,
    boolFalse: false,
  };
  const seeded: Record<string, Record<string, unknown>> = {
    '__ready/check': { ok: true },
    'float_cases/fractional_is_float': { value: 1.5 },
    'float_cases/integer_is_float': { value: 2 },
    'float_cases/integer_is_int': { value: 2 },
    'float_cases/nested_fractional_is_float': { nested: { price: 1.5 } },
    'float_cases/plain_tagged_map_is_float': { value: { __type: 'float', value: 1.5 } },
    'float_cases/plain_tagged_map_is_map': { value: { __type: 'float', value: 1.5 } },
    'update_resource_eq_null/existing': { owner: 'alice', ratio: 1.5 },
    'update_resource_neq_null/existing': { owner: 'alice', ratio: 1.5 },
    'write_resource_null_and_incoming/existing': { owner: 'alice', ratio: 1.5 },
  };
  for (const caseId of STRICT_BOOL_CASE_IDS) {
    seeded[`bool_cases/${caseId}`] = { ...boolDoc };
  }
  return seeded;
}

export function buildExplicitDoubleRestPayload(spec: ExplicitDoubleSeedSpec): {
  fields: Record<string, unknown>;
  expectedDoubles: ExpectedRestDoubleField[];
} {
  if (spec.nested) {
    return {
      fields: {
        nested: {
          mapValue: {
            fields: {
              price: { doubleValue: spec.value },
            },
          },
        },
      },
      expectedDoubles: [{ path: ['nested', 'price'], value: spec.value }],
    };
  }
  return {
    fields: {
      value: { doubleValue: spec.value },
    },
    expectedDoubles: [{ path: ['value'], value: spec.value }],
  };
}

export async function observeFirestoreRulesStrictBoolFloatAndCreate(
  subject: RulesStrictBoolFloatCreateSubject,
): Promise<Record<string, unknown>> {
  const strictBooleanControlFlow: Record<string, string> = {};
  for (const caseId of STRICT_BOOL_CASE_IDS) {
    strictBooleanControlFlow[caseId] = await subject.readOutcome(`bool_cases/${caseId}`);
  }

  const storedDoubleIdentity: Record<string, string> = {};
  for (const caseId of STORED_FLOAT_CASE_IDS) {
    storedDoubleIdentity[caseId] = await subject.readOutcome(`float_cases/${caseId}`);
  }

  const createDoubleIdentity = {
    fractionalIsFloat: await subject.setOutcome('float_create_is_float/frac', { value: 1.5 }),
    nestedFractionalIsFloat: await subject.setOutcome('float_create_nested_is_float/frac', {
      nested: { price: 1.5 },
    }),
    integerIsFloat: await subject.setOutcome('float_create_is_float/int', { value: 2 }),
    negativeZeroIsFloat: await subject.setOutcome('float_create_is_float/neg_zero', { value: -0 }),
    plainTaggedMapIsFloat: await subject.setOutcome('float_create_is_float/tagged', {
      value: { __type: 'float', value: 1.5 },
    }),
    plainTaggedMapIsMap: await subject.setOutcome('float_create_tagged_is_map/tagged', {
      value: { __type: 'float', value: 1.5 },
    }),
  };

  const incoming = { owner: 'alice', ratio: 1.5 };
  const createResourceSemantics = {
    resourceEqNullOnCreate: await subject.setOutcome('create_resource_eq_null/doc1', incoming),
    resourceNeqNullOnCreate: await subject.setOutcome('create_resource_neq_null/doc1', incoming),
    resourceEqNullDiscriminatorOnCreate: await subject.setOutcome(
      'create_resource_eq_null_discriminator/doc1',
      incoming,
    ),
    resourceEqNullOnMergeCreate: await subject.setOutcome(
      'create_resource_eq_null/merge1',
      incoming,
      { merge: true },
    ),
    resourceEqNullOnExistingUpdate: await subject.setOutcome(
      'update_resource_eq_null/existing',
      { owner: 'alice', ratio: 2.5 },
    ),
    resourceNeqNullOnExistingUpdate: await subject.setOutcome(
      'update_resource_neq_null/existing',
      { owner: 'alice', ratio: 2.5 },
    ),
    resourceDataReadOnCreate: await subject.setOutcome('create_resource_data_read/doc1', incoming),
    requestResourceDataMatchOnCreate: await subject.setOutcome(
      'create_request_resource_match/match',
      incoming,
    ),
    requestResourceDataMismatchOnCreate: await subject.setOutcome(
      'create_request_resource_match/mismatch',
      { owner: 'bob', ratio: 1.5 },
    ),
    writeResourceNullAndIncomingOnCreate: await subject.setOutcome(
      'write_resource_null_and_incoming/doc1',
      incoming,
    ),
    writeResourceNullAndIncomingOnExisting: await subject.setOutcome(
      'write_resource_null_and_incoming/existing',
      { owner: 'alice', ratio: 2.5 },
    ),
  };

  return {
    strictBooleanControlFlow,
    storedDoubleIdentity,
    createDoubleIdentity,
    createResourceSemantics,
  };
}

export const probe: Probe = {
  rig: 'sdk-probes',
  requires: ['web-config', 'firestore-rules', 'admin-auth', 'admin-firestore'],
  oracleTier: 'live-firebase-backend',
  pendingRowLink: true,
  matrixRow: '',
  rowIds: [],
  description:
    'Live Firestore security-rules verdicts via firebase/firestore for strict boolean &&, ||, and ternary operands (including error discriminators and absorption), stored and incoming double/float identity (fractional numbers, -0, REST-seeded integral doubleValue, and plain __type maps), and create-time resource vs request.resource semantics.',
  async observe(): Promise<Record<string, unknown>> {
    const [{ captureFirestoreOutcome }, { withScopedFirestoreRulesSession }] = await Promise.all([
      import('../../src/firestore-scoped-rules-probe-guards.ts'),
      import('../../src/firestore-scoped-rules-probe-session.ts'),
    ]);

    return withScopedFirestoreRulesSession(
      {
        prefix: 'sbf',
        label: 'strict-bool-float-create',
        markerFor: (runId) => `@pyric/oracle-strict-bool-float-${runId}`,
        buildRulesBlock: buildStrictBoolFloatCreateRulesBlock,
      },
      async (ctx) => {
        const client = ctx.openClient('client');
        await ctx.signInClient(client, 'reader');

        for (const [relPath, docData] of Object.entries(seedDataForStrictBoolFloatCreate())) {
          await ctx.adminDb.doc(`${ctx.basePath}/${relPath}`).set(docData);
        }
        for (const spec of EXPLICIT_DOUBLE_SEEDS) {
          const payload = buildExplicitDoubleRestPayload(spec);
          await ctx.seedRestDocument(spec.relPath, payload.fields, payload.expectedDoubles);
        }

        await ctx.waitForReady([{ label: 'client', db: client.db }]);

        const { doc, getDoc, setDoc } = ctx.firestoreSdk;
        const subject: RulesStrictBoolFloatCreateSubject = {
          readOutcome(relPath) {
            return captureFirestoreOutcome(
              () => getDoc(doc(client.db, `${ctx.basePath}/${relPath}`)),
              { label: `getDoc ${relPath}` },
            );
          },
          setOutcome(relPath, data, options) {
            return captureFirestoreOutcome(
              () => {
                const ref = doc(client.db, `${ctx.basePath}/${relPath}`);
                if (options !== undefined) {
                  return setDoc(ref, data, options);
                }
                return setDoc(ref, data);
              },
              { label: `setDoc ${relPath}` },
            );
          },
        };

        return observeFirestoreRulesStrictBoolFloatAndCreate(subject);
      },
    );
  },
};
