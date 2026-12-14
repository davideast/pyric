/**
 * Apply a stream of sandbox events onto a persisted branch.
 *
 * The events come from one of two places and never from a default: an event
 * list the caller passes, or a recorded session file the caller names. A call
 * that named neither is refused rather than reaching for the last recorded
 * session, because applying a session the caller did not name would change a
 * branch in a way nothing asked for.
 */
import { captureNamedFirestoreState } from 'pyric/firestore/internal';
import type { SandboxEvent } from 'pyric/sandbox';
import { loadBranch, saveBranch } from 'pyric/sandbox/branches/store';
import { z } from 'zod';

import { CAPTURE_RELATIVE_PATH } from '../../../../serve/capture-store.js';

import {
  branchName,
  readSessionEventsForApply,
  refuseAmbiguousSource,
  refuseUnknownBranch,
  projectPathWithin,
} from '../../arguments/sandbox.js';
import {
  applyEventsWithNamedFirestore,
  hydrateLoadedBranchNamedFirestore,
  writeBranchNamedFirestore,
} from '../../branch-firestore-databases.js';
import { syncHostedBranchObjects } from '../../branch-storage-refs.js';
import { operationFailure } from '../../context.js';
import { failFor } from '../../method-validation.js';
import type { MethodRecord } from '../../method-types.js';
import type { OperationResult } from '../../types.js';

/** The events one call applies, or the refusal that says why it applies none. */
type EventSource = { events: SandboxEvent[] } | { refusal: OperationResult };

/** Read the events a call names, from its own list or from the session it points at. */
function eventsFor(args: Record<string, unknown>, projectDir: string): EventSource {
  if (Array.isArray(args.events)) return { events: args.events as SandboxEvent[] };
  const named = String(args.sessionPath);
  const resolved = projectPathWithin(projectDir, named, 'sessionPath', failFor('sandbox', 'apply'));
  if (!('path' in resolved)) return { refusal: resolved };
  const read = readSessionEventsForApply(resolved.path, named);
  if ('message' in read) {
    return { refusal: operationFailure(read.message) };
  }
  return { events: read.events };
}

export default {
  tool: 'sandbox',
  method: 'apply',
  runsIn: 'bridge',
  sdkOrigin: 'pyric',
  effect: 'write',
  signature: 'apply(branch, events? | sessionPath?)',
  description: 'Re-issue events onto a branch.',
  args: z.object({
    branch: branchName,
    events: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe('Sandbox events in the recorded session format, applied in order.'),
    sessionPath: z
      .string()
      .optional()
      .describe(
        `A recorded session file, relative to the project directory, such as ${CAPTURE_RELATIVE_PATH}.`,
      ),
  }),
  operation: 'apply_sandbox_events',
  renames: { session: 'sessionPath', history: 'events', log: 'events' },
  example: { branch: 'draft', sessionPath: CAPTURE_RELATIVE_PATH },
  validate: (args, { fail }) => refuseAmbiguousSource(args, fail),
  async handler(args, ctx) {
    const name = String(args.branch);
    const loaded = await loadBranch(ctx.projectDir, name);
    if (loaded === null) {
      return refuseUnknownBranch(ctx.projectDir, name, failFor('sandbox', 'apply'));
    }
    const source = eventsFor(args, ctx.projectDir);
    if ('refusal' in source) {
      loaded.branch.sandbox.dispose();
      return source.refusal;
    }
    const { baseNamed } = hydrateLoadedBranchNamedFirestore(ctx.projectDir, name, loaded.branch);
    applyEventsWithNamedFirestore(loaded.branch, source.events);
    const afterNamed = captureNamedFirestoreState(loaded.branch.sandbox);
    const manifest = await saveBranch(ctx.projectDir, name, loaded.branch, {
      base: loaded.manifest.base,
      created: loaded.manifest.created,
    });
    writeBranchNamedFirestore(ctx.projectDir, name, baseNamed, afterNamed);
    syncHostedBranchObjects(ctx, name);
    loaded.branch.sandbox.dispose();
    return {
      ok: true,
      summary: `Applied ${source.events.length} events to branch '${name}'.`,
      data: { branch: name, applied: source.events.length, eventCount: manifest.eventCount },
    };
  },
} satisfies MethodRecord;
