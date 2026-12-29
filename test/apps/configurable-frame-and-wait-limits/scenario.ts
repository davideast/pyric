import assert from "node:assert/strict";
import { scenario } from "../driver.ts";

const MiB = 1024 * 1024;

function parseResult(output: string): Record<string, unknown> {
  const match = output.match(/^RESULT (.*)$/m);
  assert.ok(match, `missing RESULT line:\n${output}`);
  return JSON.parse(match[1]) as Record<string, unknown>;
}

export default scenario(async (app) => {
  await app.step("pyric run --wait uses pyric.json waitSeconds and reports hint on timeout", async () => {
    const res = await app.pyric(["run", "--sandbox", "http://127.0.0.1:1", "--wait", "--", "node", "-e", "0"]);
    assert.equal(res.code, 2, `expected exit 2, got ${res.code}:\n${res.output}`);
    assert.match(res.output, /after waiting 0\.2s/);
    assert.match(res.output, /--wait=<seconds>/);
    assert.match(res.output, /waitSeconds in pyric\.json/);
  });

  const host2 = await app.step("start hosted dev server using pyric.json bridge.maxFrameMiB=2", () =>
    app.devServer(),
  );

  await app.step("health advertises 2 MiB maxFrameBytes from pyric.json", async () => {
    const health = (await fetch(`${host2.url}/__pyric/health`).then((r) => r.json())) as {
      maxFrameBytes?: number;
    };
    assert.equal(health.maxFrameBytes, 2 * MiB);
  });

  await app.step("Node admin and client SDKs enforce 2 MiB limit with hint", async () => {
    const { output } = await app.serverScript("check-limits.mjs", ["check-2"], {
      env: { PYRIC_SANDBOX: `remote:${host2.url}` },
    });
    const result = parseResult(output) as {
      smallLen: number;
      adminOver: { ok: boolean; message?: string };
      clientOver: { ok: boolean; message?: string };
    };
    assert.equal(result.smallLen, 1 * MiB);
    assert.equal(result.adminOver.ok, false);
    assert.match(result.adminOver.message ?? "", /2 MiB/);
    assert.match(result.adminOver.message ?? "", /bridge\.maxFrameMiB/);
    assert.equal(result.clientOver.ok, false);
    assert.match(result.clientOver.message ?? "", /2 MiB/);
    assert.match(result.clientOver.message ?? "", /bridge\.maxFrameMiB/);
  });

  await app.step("browser page adopts 2 MiB limit and rejects 3 MiB write with hint", async () => {
    const page = await app.page(host2.url);
    const small = (await page.evaluate(() => (window as unknown as { limitProbe: { readSmall(): Promise<{ exists: boolean; len: number }> } }).limitProbe.readSmall()));
    assert.deepEqual(small, { exists: true, len: 1 * MiB });
    const over = (await page.evaluate(() => (window as unknown as { limitProbe: { tryWrite(m: number): Promise<{ ok: boolean; message?: string }> } }).limitProbe.tryWrite(3)));
    assert.equal(over.ok, false);
    assert.match(over.message ?? "", /2 MiB/);
    assert.match(over.message ?? "", /bridge\.maxFrameMiB/);
  });

  await app.step("stop 2 MiB host", () => host2.process.stop());

  const host4 = await app.step("start hosted dev server with Vite plugin bridge.maxFrameMiB=4 override", () =>
    app.devServer({ env: { PLUGIN_MAX_FRAME_MIB: "4" } }),
  );

  await app.step("Vite plugin override advertises 4 MiB and accepts 3 MiB payload", async () => {
    const health = (await fetch(`${host4.url}/__pyric/health`).then((r) => r.json())) as {
      maxFrameBytes?: number;
    };
    assert.equal(health.maxFrameBytes, 4 * MiB);
    const { output } = await app.serverScript("check-limits.mjs", ["check-4"], {
      env: { PYRIC_SANDBOX: `remote:${host4.url}` },
    });
    const result = parseResult(output) as { mediumLen: number };
    assert.equal(result.mediumLen, 3 * MiB);
  });
});
