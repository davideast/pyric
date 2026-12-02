import 'fake-indexeddb/auto';
import { describe, expect, it } from 'bun:test';
import { RTDB_INFO_READ_EXEMPTION_REASON } from 'pyric/rules/internal/rtdb';
import { initializeSandbox } from 'pyric/sandbox';
import { setRules } from 'pyric/sandbox/database';
import { buildSandboxDispatcher } from '../../../../src/bridge/client/dispatch.js';
import { createSurfaceContext } from '../../../../src/bridge/surface/context.js';
import { renderSurface } from '../../../../src/bridge/surface/index.js';
import { DATABASE_RULES } from '../../../../src/bridge/surface/rules-engines/database.js';

const surface = renderSurface(undefined);
const DENY_ALL = {
  rules: {
    '.read': false,
    '.write': false,
    items: { $id: { '.read': 'auth != null' } },
  },
};

function rulesTool() {
  const tool = surface.tools.find((candidate) => candidate.name === 'rules');
  if (!tool) throw new Error('no rules tool');
  return tool;
}

describe('rules.explainDenial, rules.simulate, and rtdb_simulate_access on /.info/* (#3511)', () => {
  it('allows reads under /.info/* with the shared exemption reason and reports writes UNSUPPORTED', async () => {
    const sandbox = initializeSandbox();
    const ctx = createSurfaceContext(sandbox);
    const installed = await DATABASE_RULES.install(ctx, JSON.stringify(DENY_ALL));
    expect(installed.ok).toBe(true);
    const tool = rulesTool();

    for (const path of ['.info/connected', '.info/serverTimeOffset', '.info']) {
      const explained = await tool.execute(
        { method: 'explainDenial', args: { service: 'database', operation: 'read', path } },
        ctx,
      );
      expect(explained.ok).toBe(true);
      expect(explained.data).toMatchObject({
        allowed: true,
        case: {
          decision: 'ALLOW',
          matchedPath: '/.info',
          matchedRule: '',
          reason: RTDB_INFO_READ_EXEMPTION_REASON,
          trace: [],
        },
      });

      const simulated = await tool.execute(
        { method: 'simulate', args: { service: 'database', operation: 'read', path } },
        ctx,
      );
      expect(simulated.ok).toBe(true);
      expect(simulated.data).toMatchObject({
        decision: 'ALLOW',
        allowed: true,
        matchedPath: '/.info',
        matchedRule: '',
        reason: RTDB_INFO_READ_EXEMPTION_REASON,
        trace: [],
      });
    }

    const writeExplained = await tool.execute(
      {
        method: 'explainDenial',
        args: { service: 'database', operation: 'write', path: '.info/connected', data: false },
      },
      ctx,
    );
    expect(writeExplained.ok).toBe(true);
    expect(writeExplained.data).toMatchObject({
      allowed: false,
      case: {
        decision: 'UNSUPPORTED',
        why: 'unsupported',
        reason: "set failed = Can't modify data under /.info/",
        trace: [],
      },
    });
  });

  it('rtdb_simulate_access returns ALLOW for /.info reads and UNSUPPORTED for /.info writes', async () => {
    const sandbox = initializeSandbox();
    setRules(sandbox, DENY_ALL);
    const dispatch = buildSandboxDispatcher(sandbox);

    const readRes = await dispatch('rtdb_simulate_access', {
      operation: 'read',
      path: '/.info/serverTimeOffset',
      auth: null,
    });
    expect(readRes).toMatchObject({
      ok: true,
      data: {
        decision: 'ALLOW',
        allowed: true,
        unsupported: false,
        matchedPath: '/.info',
        matchedRule: '',
        reason: RTDB_INFO_READ_EXEMPTION_REASON,
        trace: [],
      },
    });

    const writeRes = await dispatch('rtdb_simulate_access', {
      operation: 'write',
      path: '/.info/connected',
      auth: null,
      newData: false,
    });
    expect(writeRes).toMatchObject({
      ok: false,
      data: {
        decision: 'UNSUPPORTED',
        allowed: false,
        unsupported: true,
        reason: "set failed = Can't modify data under /.info/",
      },
    });
  });
});
