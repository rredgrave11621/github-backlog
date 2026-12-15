import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

test("dedicated dashboard pages use clean paths with direct-load server fallback", async () => {
  const [html, script, server] = await Promise.all([
    readFile(fileURLToPath(new URL("../public/index.html", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../public/app.js", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../server.js", import.meta.url)), "utf8")
  ]);

  assert.match(html, /class="brand" href="\/"/);
  assert.match(script, /url\.pathname = open \? `\/\$\{page\}` : "\/"/);
  assert.match(script, /function dedicatedPageFromLocation\(\)/);
  assert.doesNotMatch(script, /url\.hash = page/);
  assert.match(server, /new Set\(\["\/", "\/backlog", "\/members", "\/organization", "\/repository-health", "\/settings"\]\)/);
  assert.match(server, /dashboardRoutes\.has\(normalizedPath\)/);
});

test("Home lists organizations without showing or loading the dashboard", async () => {
  const [html, script, styles] = await Promise.all([
    readFile(new URL("../public/index.html", import.meta.url), "utf8"),
    readFile(new URL("../public/app.js", import.meta.url), "utf8"),
    readFile(new URL("../public/styles.css", import.meta.url), "utf8")
  ]);
  assert.match(html, /id="navHome"[^>]*aria-current="page"/);
  assert.match(html, /id="homePage"[^>]*aria-labelledby="homeHeading"/);
  assert.match(html, /id="backlogContent"[^>]*hidden/);
  assert.match(html, /id="dashboardSidebar"[^>]*hidden/);
  assert.match(html, /id="dashboardTopbar"[^>]*hidden/);
  assert.match(styles, /\.app-shell\.home-layout\s*\{\s*display:\s*block/);
  assert.match(script, /byId\("dashboardSidebar"\)\.hidden = visible/);
  assert.match(script, /byId\("dashboardTopbar"\)\.hidden = visible/);
  assert.doesNotMatch(html, /id="homeOpenBacklog"/);
  assert.match(html, /id="organizationSetup"[^>]*hidden/);
  assert.match(html, /id="adminProtectedSettings" hidden/);
  assert.match(script, /return openHomePage\(\{ updateHistory: false \}\)/);
  assert.match(script, /function showDashboard\(\)[\s\S]{0,150}startDashboardReports\(\)/);
  assert.match(script, /href="\/backlog\?org=\$\{encodeURIComponent\(org\)\}"/);
  assert.match(script, /class="home-org-name">\s*<span class="org-avatar" aria-hidden="true">[\s\S]{0,200}<img data-org-login=/);
  assert.match(script, /updateOrganizationAvatar\(avatar, avatar\.dataset\.orgLogin\)/);
  assert.match(script, /function loadLive\(\) \{\s*if \(!state\.adminSession\.authenticated\) return;/);
});

test("scoring rules stay visible with no methodology modal or stale AI copy", async () => {
  const [html, script] = await Promise.all([
    readFile(new URL("../public/index.html", import.meta.url), "utf8"),
    readFile(new URL("../public/app.js", import.meta.url), "utf8")
  ]);
  assert.match(html, /id="policyTitle">Scoring policy/);
  assert.match(html, /id="repositoryDetailDialog"/);
  for (const source of [html, script]) {
    assert.doesNotMatch(source, /methodologyDialog|methodologyButton|navHelp|LLM|Grounded AI brief/);
  }
});

test("initial administrator setup is independent of GitHub, and the browser manages credentials per organization", async () => {
  const [html, script, compose] = await Promise.all([
    readFile(new URL("../public/index.html", import.meta.url), "utf8"),
    readFile(new URL("../public/app.js", import.meta.url), "utf8"),
    readFile(new URL("../compose.yaml", import.meta.url), "utf8")
  ]);
  assert.match(html, /Organization token/);
  assert.match(html, /id="adminProtectedSettings" hidden/);
  assert.match(script, /setupKey: byId\("adminSetupProof"\)\.value/);
  assert.doesNotMatch(script, /setupMethod.*github-token/);
  assert.match(script, /JSON.stringify\(\{ token, org \}\)/);
  assert.match(script, /\/api\/github-auth\?org=\$\{encodeURIComponent\(org\)\}/);
  assert.doesNotMatch(compose, /\b(?:GH_TOKEN|GH_TOKEN_FILE|GITHUB_TOKEN):/);
});

test("the current organization is displayed as a noninteractive header label", async () => {
  const [html, script] = await Promise.all([
    readFile(new URL("../public/index.html", import.meta.url), "utf8"),
    readFile(new URL("../public/app.js", import.meta.url), "utf8")
  ]);
  assert.match(html, /<div class="org-identity">\s*<span class="org-avatar" aria-hidden="true">\s*<span id="orgInitial">G<\/span>\s*<img id="orgAvatar"[^>]*hidden>\s*<\/span>\s*<b id="orgName">GitHub<\/b>/);
  assert.match(script, /renderOrganizationIdentity\(state\.data\.org\)/);
  assert.match(script, /https:\/\/github\.com\/\$\{encodeURIComponent\(org\)\}\.png\?size=80/);
  assert.match(script, /updateOrganizationAvatar\(byId\("orgAvatar"\), org\)/);
  assert.match(script, /avatar\.onerror = \(\) => \{ avatar\.hidden = true;/);
  assert.doesNotMatch(html + script, /orgSwitcher/);
});
