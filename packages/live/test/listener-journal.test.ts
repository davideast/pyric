import { afterEach, describe, expect, test } from 'bun:test';
import { createSdkActivityJournal } from 'pyric/sandbox/internal';
import { journalLiveListener } from '../../cli/src/serve/entries/live-listener-journal.js';
import { observedListener, type LiveObserver } from '../src/observe.js';
import { wrapLiveModule } from '../src/modules.js';

describe('live listener creation-frame attribution through @pyric/live wrappers', () => {
  const journals: Array<ReturnType<typeof createSdkActivityJournal>> = [];

  afterEach(() => {
    for (const journal of journals.splice(0)) journal.dispose();
  });

  function makeJournaledObserver(): {
    journal: ReturnType<typeof createSdkActivityJournal>;
    observer: LiveObserver;
  } {
    const journal = createSdkActivityJournal({ now: () => 1_000, monotonicNow: () => 1 });
    journals.push(journal);
    const observer: LiveObserver = Object.assign(() => undefined, {
      journal: (listener: Parameters<typeof journalLiveListener>[0]) => journalLiveListener(listener, journal),
    });
    return { journal, observer };
  }

  const firestore = { app: { options: { projectId: 'demo' } } };
  const lobbyDoc = { type: 'document', firestore, path: 'rooms/lobby' };

  function listenToLobbyFromComponent(
    subscribe: (...args: unknown[]) => unknown,
    ...rest: unknown[]
  ): unknown {
    // Not a tail call: JavaScriptCore drops a tail caller's frame.
    const unsubs = [subscribe(lobbyDoc, ...rest)];
    return unsubs[0];
  }

  test('attributes onSnapshot to the caller outside observe.ts, listener-journal.ts, and live-listener-journal.ts', () => {
    const { journal, observer } = makeJournaledObserver();
    const subscribe = observedListener(
      { module: 'firebase/firestore', name: 'onSnapshot', observer },
      () => () => undefined,
    );

    listenToLobbyFromComponent(subscribe, () => undefined);

    const owners = journal.records()[0]?.owners ?? [];
    expect(owners).toHaveLength(1);
    expect(owners[0]).toMatchObject({
      kind: 'frame',
      function: 'listenToLobbyFromComponent',
    });
    const frame = owners[0] as { file: string };
    expect(frame.file).toEndWith('/packages/live/test/listener-journal.test.ts');
  });

  test('forwards explicit { owner } options on Firestore onSnapshot and RTDB onValue', () => {
    const { journal, observer } = makeJournaledObserver();
    const firestoreSubscribe = observedListener(
      { module: 'firebase/firestore', name: 'onSnapshot', observer },
      () => () => undefined,
    );
    listenToLobbyFromComponent(firestoreSubscribe, { owner: 'lobby-panel' }, () => undefined);

    const database = {
      app: { options: { projectId: 'demo' } },
      _repoInternal: { repoInfo_: { namespace: 'demo-default-rtdb' } },
    };
    const row = wrapLiveModule(
      'live-database',
      'firebase/database',
      { onValue: (..._args: unknown[]) => () => undefined, off: () => undefined, getDatabase: () => database },
      { observer, sdkVersion: '12.0.0', client: 'node' },
    );
    const dbRef = { _repo: database._repoInternal, _path: { toString: () => '/scores' } };

    function listenScoresFromWidget(): unknown {
      // Not a tail call: JavaScriptCore drops a tail caller's frame.
      const unsubs = [row.onValue(dbRef, () => undefined, { owner: 'scores-widget' })];
      return unsubs[0];
    }
    listenScoresFromWidget();

    expect(journal.records()[0]?.owners).toMatchObject([
      { kind: 'frame', function: 'listenToLobbyFromComponent' },
      { kind: 'tag', name: 'lobby-panel' },
    ]);
    expect(journal.records()[1]?.owners).toMatchObject([
      { kind: 'frame', function: 'listenScoresFromWidget' },
      { kind: 'tag', name: 'scores-widget' },
    ]);
  });
});
