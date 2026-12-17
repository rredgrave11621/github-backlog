import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

test("test execution and image security share one dedicated Repository Health page", async () => {
  const [html, script, styles] = await Promise.all([
    readFile(fileURLToPath(new URL("../public/index.html", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../public/js/app.js", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../public/styles.css", import.meta.url)), "utf8")
  ]);

  assert.match(html, /id="navHealth"[^>]*>[^<]*<span>◈<\/span> Repository health/);
  assert.doesNotMatch(html, /id="navHealth"[^>]*data-nav-scroll/);
  assert.match(html, /id="repositoryHealthSection"[^>]*hidden/);
  assert.doesNotMatch(html, /id="repositoryHealthSection"[^>]*data-nav-section/);
  assert.match(html, /data-health-scroll="ciInventorySection">Test health/);
  assert.match(html, /data-health-scroll="containerSecuritySection">Image security/);
  assert.doesNotMatch(html, /Back to dashboard|data-close-health-page/);
  assert.doesNotMatch(html, /id="navCi"|id="navSecurity"/);
  assert.doesNotMatch(html, /id="ciInventorySection"[^>]*data-nav-section|id="containerSecuritySection"[^>]*data-nav-section/);
  assert.match(script, /function openRepositoryHealthPage/);
  assert.match(script, /updatePageUrl\("repository-health", true\)/);
  assert.match(script, /setActiveNav\("navHealth"\)/);
  assert.match(styles, /\.repository-health-section, \.organization-page \{ position: fixed;/);
});
