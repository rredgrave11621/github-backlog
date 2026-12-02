import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

test("dedicated dashboard pages use clean paths with direct-load server fallback", async () => {
  const [html, script, server] = await Promise.all([
    readFile(fileURLToPath(new URL("../public/index.html", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../public/app.js", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../server.mjs", import.meta.url)), "utf8")
  ]);

  assert.match(html, /class="brand" href="\/"/);
  assert.match(script, /url\.pathname = open \? `\/\$\{page\}` : "\/"/);
  assert.match(script, /function dedicatedPageFromLocation\(\)/);
  assert.doesNotMatch(script, /url\.hash = page/);
  assert.match(server, /new Set\(\["\/", "\/members", "\/organization", "\/repository-health", "\/settings"\]\)/);
  assert.match(server, /dashboardRoutes\.has\(normalizedPath\)/);
});
