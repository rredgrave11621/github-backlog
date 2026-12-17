import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

test("members and repositories have separate navigation categories and clean routes", async () => {
  const [html, script, routes, workItems, styles] = await Promise.all([
    readFile(fileURLToPath(new URL("../public/index.html", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../public/js/app.js", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../public/js/core/routes.js", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../public/js/features/backlog/work-items.js", import.meta.url)), "utf8"),
    readFile(fileURLToPath(new URL("../public/styles.css", import.meta.url)), "utf8")
  ]);

  assert.match(html, /id="navOrganization"[^>]*>[^<]*<span>▦<\/span> Organization/);
  assert.match(html, /id="navMembers"[^>]*>[^<]*<span>◎<\/span> Members/);
  assert.match(html, /id="organizationPage"[^>]*hidden/);
  assert.doesNotMatch(html, /data-organization-scroll/);
  assert.doesNotMatch(html, /Back to dashboard|data-close-organization-page/);
  assert.match(html, /id="personDashboard"[^>]*hidden/);
  assert.match(html, /id="personDashboardBack"[^>]*>[^<]*<span[^>]*>←<\/span> Back to members/);
  assert.match(html, /id="personHistoryHeatmapDays"/);
  assert.match(html, /id="personForecastCard"/);
  assert.match(html, /id="personHistoryLoading"[^>]*role="status"[^>]*aria-live="polite"[^>]*hidden/);
  assert.doesNotMatch(html, /id="memberDetailDialog"/);
  assert.doesNotMatch(html, /id="navPeople"|id="navRepositories"/);
  assert.doesNotMatch(html, /id="membersSection"[^>]*data-nav-section|id="repositoriesSection"[^>]*data-nav-section/);
  assert.match(script, /function openOrganizationPage/);
  assert.match(script, /function openMembersPage/);
  assert.match(script, /updatePageUrl\("organization", true\)/);
  assert.match(script, /updatePageUrl\("members", true\)/);
  assert.match(script, /setActiveNav\("navOrganization"\)/);
  assert.match(script, /setActiveNav\("navMembers"\)/);
  assert.match(routes, /url\.pathname = "\/members"/);
  assert.match(script, /function loadPersonHistory/);
  assert.match(script, /personDashboardBack[\s\S]{0,240}selectMember\(null, \{ historyMode: "push" \}\)/);
  assert.match(script, /\/api\/snapshot\/person-history/);
  assert.match(script, /response\.status === 304[\s\S]{0,1200}needsPersonHistory[\s\S]{0,1200}loadPersonHistory/);
  assert.match(script, /450 - \(Date\.now\(\) - loadingStartedAt\)/);
  assert.match(script, /function renderPersonForecast/);
  assert.match(script, /function memberTeamClassification/);
  assert.match(script, /slug: "outsource", name: "Outsource"/);
  assert.match(script, /class="member-team-group"/);
  assert.match(script, /data-primary-team/);
  assert.match(script, /\/api\/snapshot\/team-forecasts/);
  assert.match(script, /function loadTeamForecasts[\s\S]{0,400}page.dataset.directoryMode !== "members"/);
  assert.doesNotMatch(script, /function startDashboardReports[\s\S]{0,650}loadTeamForecasts\(\)/);
  assert.match(script, /team-neglect-total/);
  assert.match(script, /team-trend/);
  assert.match(script, /Primary members/);
  assert.match(script, /Secondary members/);
  assert.match(script, /member-team-role/);
  assert.match(script, /function actionSeverityCounts/);
  assert.match(script, /function severityBreakdownMarkup/);
  assert.match(script, /member-severity-breakdown/);
  assert.match(script, /team-severity-breakdown/);
  assert.match(script, /group\.severityCounts\[item\.level\] \+= 1/);
  assert.match(script, /personHistoryLoadingTitle/);
  assert.match(script, /aria-busy/);
  assert.match(html, /id="personActionsHeading">Pending work by urgency/);
  assert.match(html, /id="memberUrgencyGroups"/);
  assert.match(workItems, /Completely forgotten/);
  assert.match(workItems, /Needs attention/);
  assert.match(script, /memberUrgencyMarkup/);
  assert.match(workItems, /workItem\(item, \{ showKind: true \}\)/);
  assert.match(styles, /\.member-urgency-group\.nuke/);
  assert.match(styles, /\.flag\.work-kind/);
  assert.match(styles, /\.person-history-loading/);
  assert.match(styles, /\.person-dashboard-back/);
  assert.match(styles, /\.member-team-directory/);
  assert.match(styles, /\.member-team-chip\.primary/);
  assert.match(styles, /\.team-neglect-total/);
  assert.match(styles, /\.team-trend\.increase/);
  assert.match(styles, /\.member-team-role\.is-secondary/);
  assert.match(styles, /\.severity-counts/);
  assert.match(styles, /\.member-severity-breakdown/);
  assert.match(styles, /\.team-severity-breakdown/);
  assert.match(styles, /\.team-roster-section\.roster-primary/);
  assert.doesNotMatch(script, /team-roster-section primary/);
  assert.match(styles, /\.repository-health-section, \.organization-page \{ position: fixed;/);
});
