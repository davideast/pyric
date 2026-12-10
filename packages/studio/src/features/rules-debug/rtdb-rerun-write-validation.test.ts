import { describe, expect, test } from 'bun:test';
import { initializeSandbox } from 'pyric/sandbox';
import { setRules } from 'pyric/sandbox/database';
import { issueOp } from './rerun.js';
import type { Denial } from './model.js';

describe('Studio RTDB re-run written data validation (#1262)', () => {
  test('issueOp reports unsupported with SDK error text for invalid written keys', async () => {
    const sandbox = initializeSandbox();
    setRules(sandbox, { rules: { '.write': true } });

    const denial: Denial = {
      id: 'd1',
      at: Date.now(),
      result: 'deny',
      service: 'rtdb',
      method: 'set',
      path: '/users/alice',
      auth: { uid: 'alice' },
      resourceData: { 'a.b': 1 },
      reasons: [],
      origin: 'user',
      unsupported: false,
      rules: { engine: 'rtdb' },
    };

    const outcome = await issueOp(sandbox as never, denial);
    expect(outcome).toEqual({
      outcome: 'error',
      code: 'unsupported',
      message:
        'set failed: value argument  contains an invalid key (a.b) in property \'users.alice\'.  Keys must be non-empty strings and can\'t contain ".", "#", "$", "/", "[", or "]"',
    });
  });
});
