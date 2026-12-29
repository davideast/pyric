import assert from "node:assert/strict";
import { scenario } from "../driver.ts";

const MiB = 1024 * 1024;

export default scenario(async (app) => {
  const host = await app.step("start hosted dev server", () => app.devServer());

  const { output } = await app.step("seed and read 17 MiB parent + 20 MiB bulk write from Node", () =>
    app.serverScript("seed-and-read.mjs", [], { env: { PYRIC_SANDBOX: `remote:${host.url}` } }),
  );

  await app.step("Node admin and client SDKs read large and structured snapshots accurately", () => {
    const match = output.match(/^RESULT (.*)$/m);
    assert.ok(match, `missing RESULT line:\n${output}`);
    const result = JSON.parse(match[1]);
    assert.deepEqual(result.adminLarge, {
      exists: true,
      keys: ["partA", "partB", "partC"],
      totalLen: 17 * MiB,
    });
    assert.deepEqual(result.clientLarge, { exists: true, totalLen: 17 * MiB });
    assert.deepEqual(result.listened, { exists: true, totalLen: 17 * MiB });
    assert.deepEqual(result.adminOrderedKeys, ["second", "first"]);
    assert.deepEqual(result.clientOrderedKeys, ["second", "first"]);
    assert.deepEqual(result.adminTagsExport, { "0": "one", "2": "three" });
    assert.deepEqual(result.clientTagsExport, { "0": "one", "2": "three" });
    assert.equal(result.seenCounts.at(-1), 2);
    assert.ok(result.seenCounts.includes(1), `expected count=1 update in ${JSON.stringify(result.seenCounts)}`);
    assert.deepEqual(result.adminChildChanged, { key: "count", val: 3, exportVal: 3 });
    assert.equal(result.bulkTotal, 20 * MiB);
  });

  await app.step("browser page reads 17 MiB parent and structured exportVal over hosted bridge", async () => {
    const page = await app.page(host.url);
    const large = await page.evaluate(() => window.rtdbProbe.readLarge());
    assert.deepEqual(large, {
      exists: true,
      size: 3,
      childKeys: ["partA", "partB", "partC"],
      partALen: 5 * MiB,
      partBLen: 6 * MiB,
      partCLen: 6 * MiB,
    });
    const structured = await page.evaluate(() => window.rtdbProbe.readStructured());
    assert.deepEqual(structured.nestedExportVal, { "0": "one", "2": "three" });
    assert.deepEqual(structured.prioritizedExportVal, { score: 20, ".priority": 10 });
  });
});
