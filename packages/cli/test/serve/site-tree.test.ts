import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packSiteDocsArchive } from '../../scripts/pack-site-docs-archive.js';
import { DOCS_ARCHIVE_FILENAME } from '../../src/serve/docs-archive.js';
import { createSiteTreeHandler } from '../../src/serve/site-tree.js';
import {
  silentServeLogger,
  startStaticServer,
  type ServeHandle,
} from '../../src/serve/server.js';

const handles: ServeHandle[] = [];
afterEach(async () => {
  while (handles.length) await handles.pop()!.stop();
});

function siteFixture(): { publicDir: string; siteRoot: string } {
  const publicDir = mkdtempSync(join(tmpdir(), 'pyric-site-tree-'));
  const siteRoot = join(publicDir, 'site');
  mkdirSync(join(siteRoot, 'firestore'), { recursive: true });
  mkdirSync(join(siteRoot, 'storage'), { recursive: true });
  mkdirSync(join(siteRoot, 'studio'), { recursive: true });
  mkdirSync(join(siteRoot, '_astro'), { recursive: true });
  writeFileSync(join(siteRoot, 'index.html'), '<!doctype html><head></head>HOME');
  writeFileSync(
    join(siteRoot, 'firestore', 'index.html'),
    '<!doctype html><head></head>FIRESTORE',
  );
  writeFileSync(join(siteRoot, 'storage', 'index.html'), '<!doctype html><head></head>STORAGE');
  writeFileSync(join(siteRoot, 'studio', 'index.html'), '<!doctype html><head></head>STUDIOHUB');
  writeFileSync(join(siteRoot, '_astro', 'app.js'), '// app');
  writeFileSync(
    join(siteRoot, 'studio-routes.json'),
    JSON.stringify({ routes: ['firestore', 'storage', 'studio'] }),
  );
  return { publicDir, siteRoot };
}

function invokeRawPath(
  handler: ReturnType<typeof createSiteTreeHandler>,
  path: string,
): {
  status: number;
  location: string | undefined;
} {
  let status = 0;
  let location: string | undefined;
  const response = {
    writeHead(code: number, headers?: Record<string, string>) {
      status = code;
      location = headers?.location;
      return response;
    },
    end() { return response; },
  };
  const handled = handler(
    { url: path } as IncomingMessage,
    response as unknown as ServerResponse,
    new URL(path, 'http://localhost'),
  );
  expect(handled).toBe(true);
  return { status, location };
}

describe('Astro site tree', () => {
  it('limits SPA fallbacks to generated Studio entries', async () => {
    const { publicDir, siteRoot } = siteFixture();
    const h = await startStaticServer({
      publicDir,
      port: 0,
      host: '127.0.0.1',
      portScanLimit: 200,
      logger: silentServeLogger(),
      namespaceHandler: createSiteTreeHandler(siteRoot, '0123456789abcdef'),
    });
    handles.push(h);

    const deep = await fetch(h.url + '/__pyric/ui/firestore/users/alice');
    const deepHtml = await deep.text();
    expect(deep.status).toBe(200);
    expect(deepHtml).toContain('FIRESTORE');
    expect(deepHtml).toContain('name="pyric-worker-v" content="0123456789abcdef"');
    expect(await (await fetch(h.url + '/__pyric/ui/storage/uploads/logo.png')).text()).toContain('STORAGE');

    expect((await fetch(h.url + '/__pyric/ui/')).status).toBe(200);
    expect(await (await fetch(h.url + '/__pyric/ui/studio/anything')).text()).toContain('STUDIOHUB');
    expect((await fetch(h.url + '/__pyric/ui/home/anything')).status).toBe(404);
    expect((await fetch(h.url + '/__pyric/ui/_astro/app.js')).status).toBe(200);
    expect((await fetch(h.url + '/__pyric/ui/_astro/missing.js')).status).toBe(404);
    expect((await fetch(h.url + '/__pyric/ui/firestore/missing.js')).status).toBe(404);
    expect((await fetch(h.url + '/__pyric/ui/firestore/missing.css')).status).toBe(404);
    expect((await fetch(
      h.url + '/__pyric/ui/firestore/users/logo.png/child',
    )).status).toBe(404);
    expect((await fetch(
      h.url + '/__pyric/ui/firestore/a.b/c',
    )).status).toBe(404);
    const handler = createSiteTreeHandler(siteRoot, '0123456789abcdef');
    const traversal = invokeRawPath(
      handler,
      '/__pyric/ui/%2e%2e%2f%2e%2e%2f%2e%2e%2ftmp',
    );
    expect(traversal.status).toBe(404);
    expect(traversal.location).toBeUndefined();
    expect(invokeRawPath(
      handler,
      '/__pyric/ui/firestore/%2e%2e/assets/index.json',
    ).status).toBe(404);
    expect(invokeRawPath(
      handler,
      '/__pyric/ui/storage/%2e%2e%5cassets/index.json',
    ).status).toBe(404);
    expect((await fetch(h.url + '/__pyric/ui/not-a-service')).status).toBe(404);
  });
});

describe('Astro site tree redirects', () => {
  it('carries the query string through the trailing-slash redirects', () => {
    const { siteRoot } = siteFixture();
    const handler = createSiteTreeHandler(siteRoot);

    // The mount path itself.
    expect(invokeRawPath(handler, '/__pyric/ui?view=listeners')).toEqual({
      status: 301,
      location: '/__pyric/ui/?view=listeners',
    });

    // A directory under the mount, which is how the Studio hub is served.
    expect(invokeRawPath(handler, '/__pyric/ui/studio?view=listeners&listener=l-1')).toEqual({
      status: 301,
      location: '/__pyric/ui/studio/?view=listeners&listener=l-1',
    });

    // No query, no trailing `?`.
    expect(invokeRawPath(handler, '/__pyric/ui/studio')).toEqual({
      status: 301,
      location: '/__pyric/ui/studio/',
    });
  });
});

describe('Astro site tree hosted HTML stamps', () => {
  it('declares hosted mode without projectKey or sessionToken on non-bootstrapped requests and blocks remote peers', async () => {
    const { publicDir, siteRoot } = siteFixture();
    const projectPath = '/workspace/studio-project';
    const token = 'studio-boot-token';
    const h = await startStaticServer({
      publicDir,
      port: 0,
      host: '127.0.0.1',
      portScanLimit: 200,
      logger: silentServeLogger(),
      namespaceHandler: createSiteTreeHandler(siteRoot, '0123456789abcdef', projectPath, token, '127.0.0.1'),
    });
    handles.push(h);

    const framedRes = await fetch(`${h.url}/__pyric/ui/studio/`, {
      headers: {
        'sec-fetch-site': 'same-site',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'iframe',
      },
    });
    const framedHtml = await framedRes.text();
    expect(framedRes.status).toBe(200);
    expect(framedHtml).toContain('"hosted":true');
    expect(framedHtml).toContain('<meta name="pyric-sandbox-host" content="node" data-pyric-serve>');
    expect(framedHtml).not.toContain(projectPath);
    expect(framedHtml).not.toContain('data-project-key=');
    expect(framedHtml).not.toContain(token);

    const localRes = await fetch(`${h.url}/__pyric/ui/studio/`, {
      headers: {
        'sec-fetch-site': 'none',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      },
    });
    const localHtml = await localRes.text();
    expect(localRes.status).toBe(200);
    expect(localHtml).toContain('"hosted":true');
    expect(localHtml).toContain(`data-project-key="${projectPath}"`);
    expect(localHtml).toContain(token);

    const remoteRes = await fetch(`${h.url}/__pyric/ui/studio/`, {
      headers: { 'x-pyric-remote-peer': '1' },
    });
    expect(remoteRes.status).toBe(403);
  });
});

describe('Astro site tree compressed docs archive', () => {
  it('packs docs except docs/index.html deterministically and serves HTML, Markdown, JSON, HEAD, and 301 redirects', async () => {
    const { publicDir, siteRoot } = siteFixture();
    mkdirSync(join(siteRoot, 'docs', 'overview'), { recursive: true });
    mkdirSync(join(siteRoot, 'docs', 'get-started', 'vite'), { recursive: true });
    writeFileSync(join(siteRoot, 'docs', 'index.html'), '<!doctype html>DOCS-INDEX');
    writeFileSync(join(siteRoot, 'docs', 'index.json'), JSON.stringify({ pages: [{ slug: 'overview' }] }));
    writeFileSync(join(siteRoot, 'docs', 'overview', 'index.html'), '<!doctype html>OVERVIEW-HTML');
    writeFileSync(join(siteRoot, 'docs', 'overview.md'), '# Overview\n');
    writeFileSync(join(siteRoot, 'docs', 'get-started', 'vite', 'index.html'), '<!doctype html>VITE-HTML');

    const stats = packSiteDocsArchive(siteRoot);
    expect(stats.archivedFiles).toBe(4);
    expect(existsSync(join(siteRoot, DOCS_ARCHIVE_FILENAME))).toBe(true);
    expect(existsSync(join(siteRoot, 'docs', 'index.html'))).toBe(true);
    expect(existsSync(join(siteRoot, 'docs', 'index.json'))).toBe(false);
    expect(existsSync(join(siteRoot, 'docs', 'overview'))).toBe(false);
    expect(existsSync(join(siteRoot, 'docs', 'get-started'))).toBe(false);

    // Deterministic output across repeated packs of identical trees.
    const firstArchive = readFileSync(join(siteRoot, DOCS_ARCHIVE_FILENAME));
    const second = siteFixture();
    mkdirSync(join(second.siteRoot, 'docs', 'overview'), { recursive: true });
    mkdirSync(join(second.siteRoot, 'docs', 'get-started', 'vite'), { recursive: true });
    writeFileSync(join(second.siteRoot, 'docs', 'index.html'), '<!doctype html>DOCS-INDEX');
    writeFileSync(join(second.siteRoot, 'docs', 'index.json'), JSON.stringify({ pages: [{ slug: 'overview' }] }));
    writeFileSync(join(second.siteRoot, 'docs', 'overview', 'index.html'), '<!doctype html>OVERVIEW-HTML');
    writeFileSync(join(second.siteRoot, 'docs', 'overview.md'), '# Overview\n');
    writeFileSync(join(second.siteRoot, 'docs', 'get-started', 'vite', 'index.html'), '<!doctype html>VITE-HTML');
    packSiteDocsArchive(second.siteRoot);
    expect(readFileSync(join(second.siteRoot, DOCS_ARCHIVE_FILENAME)).equals(firstArchive)).toBe(true);

    const h = await startStaticServer({
      publicDir,
      port: 0,
      host: '127.0.0.1',
      portScanLimit: 200,
      logger: silentServeLogger(),
      namespaceHandler: createSiteTreeHandler(siteRoot, undefined, undefined, 'tok-docs', '127.0.0.1'),
    });
    handles.push(h);

    // Direct access to the archive artifact is blocked.
    expect((await fetch(`${h.url}/__pyric/ui/${DOCS_ARCHIVE_FILENAME}`)).status).toBe(404);

    // On-disk docs/index.html still serves cleanly.
    expect(await (await fetch(`${h.url}/__pyric/ui/docs/`)).text()).toBe('<!doctype html>DOCS-INDEX');

    // HEAD /docs/index.json (Studio's useDocsAvailable probe) returns JSON headers & empty body.
    const headIdx = await fetch(`${h.url}/__pyric/ui/docs/index.json`, { method: 'HEAD' });
    expect(headIdx.status).toBe(200);
    expect(headIdx.headers.get('content-type')).toContain('application/json');
    expect(Number(headIdx.headers.get('content-length'))).toBeGreaterThan(0);
    expect(await headIdx.text()).toBe('');

    // Archived HTML, Markdown twin, nested route, and virtual directory 301 redirects.
    const overview = await fetch(`${h.url}/__pyric/ui/docs/overview/`);
    expect(overview.status).toBe(200);
    expect(overview.headers.get('content-type')).toContain('text/html');
    expect(await overview.text()).toBe('<!doctype html>OVERVIEW-HTML');

    const md = await fetch(`${h.url}/__pyric/ui/docs/overview.md`);
    expect(md.status).toBe(200);
    expect(md.headers.get('content-type')).toContain('text/markdown');
    expect(await md.text()).toBe('# Overview\n');

    const nested = await fetch(`${h.url}/__pyric/ui/docs/get-started/vite/`);
    expect(nested.status).toBe(200);
    expect(await nested.text()).toBe('<!doctype html>VITE-HTML');

    const redirect = await fetch(`${h.url}/__pyric/ui/docs/overview?q=search`, { redirect: 'manual' });
    expect(redirect.status).toBe(301);
    expect(redirect.headers.get('location')).toBe('/__pyric/ui/docs/overview/?q=search');

    const parentRedirect = await fetch(`${h.url}/__pyric/ui/docs/get-started`, { redirect: 'manual' });
    expect(parentRedirect.status).toBe(301);
    expect(parentRedirect.headers.get('location')).toBe('/__pyric/ui/docs/get-started/');
    expect((await fetch(`${h.url}/__pyric/ui/docs/get-started/`)).status).toBe(404);
    expect((await fetch(`${h.url}/__pyric/ui/docs/missing`)).status).toBe(404);

    // Traversal and session-token enforcement remain intact on archived docs.
    const guardedHandler = createSiteTreeHandler(siteRoot, undefined, undefined, 'tok-docs', '127.0.0.1', undefined, undefined, true);
    expect(invokeRawPath(guardedHandler, '/__pyric/ui/docs/%2e%2e/studio-routes.json').status).toBe(404);
    expect(invokeRawPath(guardedHandler, '/__pyric/ui/docs/overview/').status).toBe(401);
  });
});
