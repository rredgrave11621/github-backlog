import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

test("delivery settings use a dedicated bookmarkable page instead of a modal", async () => {
  const [html, script, styles] = await Promise.all([
    readFile(fileURLToPath(new URL("../public/index.html", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../public/js/app.js", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../public/styles.css", import.meta.url)), "utf8")
  ]);
  assert.match(html, /<section id="settingsPage" class="settings-page"[^>]*hidden>/);
  assert.doesNotMatch(html, /<dialog id="settingsPage"/);
  assert.doesNotMatch(html, /scheduleCard|navSchedule|scheduleDialog/);
  assert.doesNotMatch(html, /Back to dashboard|data-close-settings-page/);
  assert.match(script, /updatePageUrl\("settings", true\)/);
  assert.match(script, /byId\("settingsPage"\)\.hidden = false/);
  assert.doesNotMatch(script, /byId\("settingsPage"\)\.showModal/);
  assert.doesNotMatch(script, /openSchedule|closeSchedule|scheduleDialog/);
  assert.match(styles, /\.settings-page \{ position: fixed;/);
  assert.doesNotMatch(styles, /\.schedule-card|\.schedule-icon/);
});

test("delivery identity editor can search members without rebuilding the form", async () => {
  const [html, script] = await Promise.all([
    readFile(fileURLToPath(new URL("../public/index.html", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../public/js/app.js", import.meta.url)), "utf8")
  ]);
  assert.match(html, /id="chatRecipientSearch" type="search"/);
  assert.match(html, /placeholder="Name or GitHub login"/);
  assert.match(script, /function filterChatRecipients\(\)/);
  assert.match(script, /row\.dataset\.recipientSearch\.includes\(query\)/);
  assert.match(script, /row\.hidden = !matches/);
  assert.match(script, /chatRecipientSearch"\)\.addEventListener\("input", filterChatRecipients\)/);
});
