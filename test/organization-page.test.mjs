import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

test("people and repositories share one dedicated Organization page", async () => {
  const [html, script, styles] = await Promise.all([
    readFile(fileURLToPath(new URL("../public/index.html", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../public/app.js", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../public/styles.css", import.meta.url)), "utf8")
  ]);

  assert.match(html, /id="navOrganization"[^>]*>[^<]*<span>▦<\/span> Organization/);
  assert.match(html, /id="organizationPage"[^>]*hidden/);
  assert.match(html, /data-organization-scroll="membersSection">People/);
  assert.match(html, /data-organization-scroll="repositoriesSection">Repositories/);
  assert.match(html, /data-close-organization-page/);
  assert.doesNotMatch(html, /id="navPeople"|id="navRepositories"/);
  assert.doesNotMatch(html, /id="membersSection"[^>]*data-nav-section|id="repositoriesSection"[^>]*data-nav-section/);
  assert.match(script, /function openOrganizationPage/);
  assert.match(script, /updatePageUrl\("organization", true\)/);
  assert.match(script, /setActiveNav\("navOrganization"\)/);
  assert.match(styles, /\.repository-health-section, \.organization-page \{ position: fixed;/);
});
