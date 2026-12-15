/**
 * Live mode Flow painting in a React app (`react`, `react-dom`,
 * `@vitejs/plugin-react`, `@pyric/live`):
 *
 * 1. The React app signs in, mounts `<LobbyPanel>` / `<LobbyBanner>`, and
 *    subscribes to `rooms/lobby` via `onSnapshot` inside `subscribeToLobby`.
 * 2. The runtime chip's Data tab lists the live listener and enables Flow
 *    because the page's React commit hook was installed before React loaded.
 * 3. Switching the chip to Flow and triggering a live `onSnapshot` update
 *    paints the rendered React components (`LobbyPanel` / `LobbyBanner`)
 *    with the creation-frame owner (`subscribeToLobby`), never `@pyric/live`'s
 *    own wrapper file.
 */
import assert from 'node:assert/strict';
import type { Page } from 'playwright';
import { scenario, sleep, type App } from '../driver.ts';

const PROJECT = 'demo-live-flow';
const RECORDING = 'flow-recording.json';
const DOCUMENTS = `projects/${PROJECT}/databases/(default)/documents`;
const LOBBY_DOC = `${DOCUMENTS}/rooms/lobby`;

interface Replay {
  origin: string;
  unmatched(): Promise<unknown[]>;
}

function recording(format: string): Record<string, unknown> {
  const uid = 'user-1';
  const time = '2026-11-01T08:00:00.000000Z';
  const exchanges = [
    {
      kind: 'auth',
      id: 'sign-in-1',
      request: {
        method: 'POST',
        host: 'identitytoolkit.googleapis.com',
        path: '/v1/accounts:signInWithCustomToken',
        body: { token: 'client-1', returnSecureToken: true },
      },
      response: {
        status: 200,
        body: {
          kind: 'identitytoolkit#VerifyCustomTokenResponse',
          idToken: { $: 'idToken', uid, provider: 'anonymous' },
          refreshToken: { $: 'refreshToken' },
          expiresIn: '3600',
          isNewUser: true,
        },
      },
    },
    {
      kind: 'auth',
      id: 'lookup-1',
      request: {
        method: 'POST',
        host: 'identitytoolkit.googleapis.com',
        path: '/v1/accounts:lookup',
        body: { idToken: { $: 'idToken', uid } },
      },
      response: {
        status: 200,
        body: {
          kind: 'identitytoolkit#GetAccountInfoResponse',
          users: [{ localId: uid, lastLoginAt: '1794000000000', createdAt: '1794000000000' }],
        },
      },
    },
    {
      kind: 'listen',
      id: 'listen-lobby',
      as: uid,
      target: { documents: { documents: [LOBBY_DOC] } },
      batches: [
        {
          messages: [
            { targetChange: { targetChangeType: 'ADD', targetIds: [{ $: 'targetId' }] } },
            {
              documentChange: {
                document: {
                  name: LOBBY_DOC,
                  fields: { name: { stringValue: 'Lobby' }, status: { stringValue: 'Open' } },
                  createTime: time,
                  updateTime: time,
                },
                targetIds: [{ $: 'targetId' }],
              },
            },
            {
              targetChange: {
                targetChangeType: 'CURRENT',
                targetIds: [{ $: 'targetId' }],
                resumeToken: { $: 'resumeToken' },
                readTime: { $: 'readTime' },
              },
            },
          ],
        },
        {
          after: 'write-lobby',
          messages: [
            {
              documentChange: {
                document: {
                  name: LOBBY_DOC,
                  fields: { name: { stringValue: 'Lobby' }, status: { stringValue: 'Live v2' } },
                  createTime: time,
                  updateTime: { $: 'commitTime' },
                },
                targetIds: [{ $: 'targetId' }],
              },
            },
            {
              targetChange: {
                targetChangeType: 'NO_CHANGE',
                targetIds: [{ $: 'targetId' }],
                resumeToken: { $: 'resumeToken' },
                readTime: { $: 'readTime' },
              },
            },
          ],
        },
      ],
    },
    {
      kind: 'write',
      id: 'write-lobby',
      as: uid,
      writes: [
        {
          update: {
            name: LOBBY_DOC,
            fields: { name: { stringValue: 'Lobby' }, status: { stringValue: 'Live v2' } },
          },
        },
      ],
      response: {
        writeResults: [{ updateTime: { $: 'commitTime' } }],
        commitTime: { $: 'commitTime' },
      },
    },
  ];
  return {
    format,
    project: PROJECT,
    source: 'hand-written Auth REST v1 + Firestore v1 Listen/Write wire exchanges for live-mode Flow',
    exchanges,
  };
}

function isLongPollStart(entry: unknown): boolean {
  const { rpc, request } = entry as { rpc?: string; request?: { method?: string; path?: string } };
  return rpc === 'http' && request?.method === 'GET' && (request.path ?? '').startsWith('/.lp?start=t&');
}

async function startReplay(app: App): Promise<Replay> {
  const { FORMAT } = await import('../replay/format.ts');
  const { replayServerArgs, endpointsIn, unmatchedBy } = await import('../replay/process.ts');
  app.writeFile('.firebaserc', `${JSON.stringify({ projects: { default: PROJECT } })}\n`);
  app.writeFile(RECORDING, `${JSON.stringify(recording(FORMAT))}\n`);
  const server = app.commandProcess('node', replayServerArgs([`${app.dir}/${RECORDING}`], app.dir));
  await server.waitForLog(/^REPLAY \{/m, { timeoutMs: 30_000 });
  const endpoints = endpointsIn(server.output);
  assert.ok(endpoints?.origin, `the replay server named no origin:\n${server.output}`);
  return {
    origin: endpoints.origin,
    unmatched: async () => (await unmatchedBy(endpoints.origin)).filter((entry) => !isLongPollStart(entry)),
  };
}

async function eventually<T>(
  read: () => Promise<T>,
  check: (value: T) => boolean,
  what: string,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (check(value)) return value;
    if (Date.now() > deadline) {
      throw new Error(`${what}: still ${JSON.stringify(value)} after ${timeoutMs / 1000}s`);
    }
    await sleep(200);
  }
}

function blockedLines(app: App): string[] {
  return app.browserLog.filter((line) => line.includes('[blocked external'));
}

async function openFlowMode(page: Page): Promise<void> {
  const chip = page.locator('[data-pyric-runtime-chip-host]');
  await chip.waitFor({ state: 'attached', timeout: 30_000 });
  if (!await chip.locator('[data-chip-tab=listeners]').isVisible()) {
    await chip.locator('[data-expand]').click();
  }
  await chip.locator('[data-chip-tab=listeners]').click();
  await chip.locator('[data-listener-rows] [data-listener-row]').filter({ hasText: 'rooms/lobby' }).waitFor({
    state: 'visible',
    timeout: 20_000,
  });
  const flow = chip.locator('[data-listener-mode=flow]');
  await flow.waitFor({ state: 'visible', timeout: 20_000 });
  assert.equal(await flow.isDisabled(), false, 'Flow mode should be enabled on a React page');
  await flow.click();
  await eventually(
    () => flow.getAttribute('aria-selected'),
    (selected) => selected === 'true',
    'Flow mode selected',
  );
}

export default scenario(async (app) => {
  const replay = await app.step('start the replay server for the live Flow project', () => startReplay(app));

  const host = await app.step('start vite dev with React and pyricLive()', async () => {
    const started = await app.devServer();
    await started.process.waitForLog(new RegExp(`@pyric/live/vite: live mode for the Firebase project ${PROJECT}\\.`));
    return started;
  });

  const page = await app.step('open the React page and wait for the initial live onSnapshot render', async () => {
    const opened = await app.page(`${host.url}/?backend=${encodeURIComponent(replay.origin)}`);
    await opened.locator('#auth-uid').waitFor({ state: 'visible', timeout: 30_000 });
    await eventually(
      () => opened.locator('#auth-uid').textContent(),
      (text) => text === 'user-1',
      'custom token sign-in',
    );
    await eventually(
      () => opened.locator('[data-testid="lobby-status"]').textContent(),
      (text) => text === 'Open',
      'initial lobby snapshot render',
    );
    return opened;
  });

  await app.step('switch the runtime chip to Flow mode', () => openFlowMode(page));

  await app.step('a live onSnapshot delivery paints the rendered React component with creation-frame attribution', async () => {
    await page.locator('#update-lobby').click();
    await eventually(
      () => page.locator('[data-testid="lobby-status"]').textContent(),
      (text) => text === 'Live v2',
      'updated lobby snapshot render',
    );

    const banner = page.locator('[data-component="LobbyBanner"]');
    await banner.waitFor({ state: 'visible', timeout: 20_000 });
    await eventually(
      () => banner.getAttribute('data-pyric-flow'),
      (attr) => attr !== null,
      'Flow paints LobbyBanner',
    );

    const labels = await page.locator('[data-pyric-flow-label]').evaluateAll((elements) =>
      elements.map((el) => ({
        component: el.getAttribute('data-component'),
        label: el.getAttribute('data-pyric-flow-label'),
      })),
    );
    const rootPaint = labels.find((entry) => entry.label?.includes('rooms/lobby'));
    assert.ok(rootPaint, `expected a Flow root label naming rooms/lobby, saw: ${JSON.stringify(labels)}`);
    assert.match(
      rootPaint.label ?? '',
      /^subscribeToLobby · rooms\/lobby · \d+$/,
      `expected creation-frame owner subscribeToLobby in Flow badge, got: ${rootPaint.label}`,
    );
    assert.ok(
      labels.some((entry) => entry.component === 'LobbyBanner'),
      `expected LobbyBanner to be Flow-painted, saw: ${JSON.stringify(labels)}`,
    );
  });

  await app.step('all replay exchanges matched and nothing reached external hosts', async () => {
    assert.deepEqual(await replay.unmatched(), []);
    assert.deepEqual(blockedLines(app), []);
    await page.close();
    await host.process.stop();
  });
});
