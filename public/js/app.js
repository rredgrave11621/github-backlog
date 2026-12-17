import { byId, one, all, escapeHtml, safeHttpUrl, toast } from "./core/dom.js";
import { dateInTimeZone, monthInTimeZone, relativeTime, relativeTimeFuture } from "./core/dates.js";
import { dedicatedPageFromLocation, personLoginFromUrl, updatePageUrl, updatePersonUrl } from "./core/routes.js";
import { emptyData, organizationFromUrl, state } from "./core/state.js";
import { populateTimezoneOptions } from "./core/timezone-select.js";
import { readReportCache, sameReport, writeReportCache } from "./core/report-cache.js";
import { calendarIntensity, calendarPeriodLabel, calendarPeriodMonth, calendarSeverities, renderYearlyCalendar } from "./features/backlog/calendar.js";
import { searchDashboard } from "./features/backlog/dashboard-search.js";
import { avatar, botTouches, createWorkItemWidgets, initials, severityBadge } from "./features/backlog/work-items.js";
import { containerRiskBadge, containerRiskLabel, containerRiskOrder, createImageSecurity } from "./features/repository-health/image-security.js";
import { classificationLabel, createTestHealth } from "./features/repository-health/test-health.js";
import { buildMemberDirectory, isSharedBacklogQueue } from "./shared/member-directory.js";

const CI_REFRESH_INTERVAL = 5 * 60 * 1000;
const BACKLOG_SNAPSHOT_POLL_INTERVAL = 60 * 1000;
const TEST_HEALTH_AUDIT_POLL_INTERVAL = 15 * 1000;
const CONTAINER_SCAN_POLL_INTERVAL = 15 * 1000;
const navigationSections = all("[data-nav-section]");
let activeNavId = null;
let dashboardStarted = false;

const { memberUrgencyMarkup, bucket } = createWorkItemWidgets(state);
const {
  renderTestHealth,
  applyTestHealthAuditAccess,
  loadLatestTestHealth,
  loadTestHealthAuditStatus,
  saveTestHealthAuditSchedule,
  runTestHealthAuditNow
} = createTestHealth({ state, persistReportCache, renderRepositories });
const {
  renderContainerSecurity,
  applyContainerScanAccess,
  loadContainerFindingDetails,
  loadLatestContainerSecurity,
  loadContainerScanStatus,
  saveContainerScanSchedule,
  runContainerScanNow
} = createImageSecurity({ state, renderRepositories });

function persistReportCache() {
  writeReportCache(localStorage, {
    snapshot: state.data,
    testHealth: state.testHealth,
    etags: state.reportEtags
  });
}

function hydrateReportCache() {
  const cached = readReportCache(localStorage, { org: state.org });
  if (!cached) return false;
  state.data = cached.snapshot;
  state.testHealth = cached.testHealth;
  state.org = cached.org;
  state.reportEtags = cached.etags;
  state.cacheHydrated = true;
  state.loading.active = false;
  localStorage.setItem("backlog-atlas-org", cached.org);
  render();
  return true;
}

const scheduleDayLabels = {
  monday: "Monday",
  tuesday: "Tuesday",
  wednesday: "Wednesday",
  thursday: "Thursday",
  friday: "Friday",
  saturday: "Saturday",
  sunday: "Sunday"
};

function matchesFilter(item) {
  if (state.filter === "new") return item.level === "new";
  if (state.filter === "bot") return ["pull_request", "review"].includes(item.kind) && Number(item.interaction?.botTouches || 0) > 0;
  if (state.filter === "ghost") return item.ghost;
  if (state.filter === "nuke") return item.level === "nuke";
  if (state.filter === "itim") return item.repoPolicy?.tier === "zero";
  return true;
}

function sortedItems(items) {
  return [...items].sort((a, b) => {
    if (state.backlogSort === "bot") return botTouches(b) - botTouches(a) || b.age - a.age || b.score - a.score;
    if (state.backlogSort === "oldest") return b.age - a.age || b.score - a.score;
    return b.score - a.score || b.age - a.age;
  });
}

function personBotTouches(person) {
  return person.items.reduce((sum, item) => sum + botTouches(item), 0);
}

function visiblePeople() {
  return state.data.people.map((person) => {
    const items = sortedItems(person.items.filter((item) => matchesFilter(item)));
    return { ...person, items };
  }).filter((person) => person.items.length)
    .sort((a, b) => {
      if (state.backlogSort === "bot") return personBotTouches(b) - personBotTouches(a) || b.neglectScore - a.neglectScore;
      if (state.backlogSort === "oldest") return Math.max(...b.items.map((item) => item.age)) - Math.max(...a.items.map((item) => item.age));
      return b.neglectScore - a.neglectScore;
    });
}

function renderPolicy() {
  const policy = state.policy;
  byId("policyTitle").textContent = `Scoring policy · v${policy.version}`;
  for (const level of ["warn", "crit", "nuke"]) {
    const rule = policy.severity[level];
    byId(`${level}RuleValue`).textContent = `${rule.minimumAgeDays}d · ${rule.points} pts`;
  }
  byId("ghostRuleValue").textContent = `×${policy.ghost.multiplier}`;
  byId("zeroRuleLabel").textContent = policy.repositories.zeroTolerance.label;
  byId("zeroRuleValue").textContent = `×${policy.repositories.zeroTolerance.multiplier}`;
  byId("lenientRuleLabel").textContent = policy.repositories.lenient.label;
  byId("lenientRuleValue").textContent = `×${policy.repositories.lenient.multiplier}`;
}

function memberTeamClassification(member) {
  if (member?.teamClassification?.primary) return member.teamClassification;
  const memberships = [...(member?.teams || [])]
    .filter((team) => team?.slug)
    .sort((left, right) => String(left.name || left.slug).localeCompare(String(right.name || right.slug)));
  return {
    primary: memberships[0] || { slug: "outsource", name: "Outsource" },
    source: memberships.length ? "github" : "fallback",
    overrideSlug: null,
    memberships
  };
}

const severityLevels = ["new", "warn", "crit", "nuke"];

function actionSeverityCounts(items = []) {
  const counts = Object.fromEntries(severityLevels.map((level) => [level, 0]));
  for (const item of items) {
    if (Object.hasOwn(counts, item.level)) counts[item.level] += 1;
  }
  return counts;
}

function severityBreakdownMarkup(counts, className, subject) {
  const readable = severityLevels.map((level) => `${level.toUpperCase()} ${counts[level] || 0}`).join(", ");
  return `<span class="severity-counts ${className}" aria-label="${escapeHtml(`${subject}: ${readable}`)}">${severityLevels.map((level) => `<span class="severity-count ${level}"><i aria-hidden="true"></i><b>${level.toUpperCase()}</b><span>${counts[level] || 0}</span></span>`).join("")}</span>`;
}

function renderMembers() {
  const renderedGroups = [...byId("membersGrid").querySelectorAll(".member-team-group")];
  const expandedTeams = new Set(renderedGroups.filter((group) => group.open).map((group) => group.dataset.teamSlug));
  const preserveExpandedState = renderedGroups.length > 0;
  const inventory = state.data.membership;
  const allMembers = state.data.members || [];
  const { members, backlogByLogin, inactiveHidden, backlogOnlyCount } = buildMemberDirectory({ members: allMembers, people: state.data.people });
  const withBacklog = members.filter((member) => (backlogByLogin.get(member.login.toLowerCase())?.items?.length || 0) > 0).length;
  const backlogOnlyLabel = backlogOnlyCount ? ` · ${backlogOnlyCount} not in visible roster` : "";
  const teamGroups = new Map();
  const ensureTeamGroup = (team) => {
    const key = team.slug || "outsource";
    if (!teamGroups.has(key)) teamGroups.set(key, {
      team,
      members: [],
      score: 0,
      actions: 0,
      associatedScore: 0,
      primaryCount: 0,
      secondaryCount: 0,
      severityCounts: actionSeverityCounts()
    });
    return teamGroups.get(key);
  };
  for (const member of members) {
    const classification = memberTeamClassification(member);
    const backlog = backlogByLogin.get(member.login.toLowerCase());
    const score = Number(backlog?.neglectScore || 0);
    const actions = Number(backlog?.items?.length || 0);
    const associations = [...new Map([classification.primary, ...(classification.memberships || [])]
      .filter((team) => team?.slug)
      .map((team) => [team.slug, team])).values()];
    for (const team of associations) {
      const group = ensureTeamGroup(team);
      const relationship = team.slug === classification.primary.slug ? "primary" : "secondary";
      group.members.push({ member, relationship });
      group.associatedScore += score;
      if (relationship === "primary") {
        group.primaryCount += 1;
        group.score += score;
        group.actions += actions;
        for (const item of backlog?.items || []) {
          if (Object.hasOwn(group.severityCounts, item.level)) group.severityCounts[item.level] += 1;
        }
      } else {
        group.secondaryCount += 1;
      }
    }
  }
  const groups = [...teamGroups.values()].sort((left, right) => {
    if (left.team.slug === "outsource") return 1;
    if (right.team.slug === "outsource") return -1;
    return right.score - left.score || right.associatedScore - left.associatedScore
      || String(left.team.name || left.team.slug).localeCompare(String(right.team.name || right.team.slug));
  });

  byId("membersGrid").hidden = members.length === 0;
  byId("membersEmpty").hidden = members.length !== 0;
  byId("memberInventoryStatus").title = inventory?.warning || "";
  if (state.data.source === "loading") {
    byId("memberInventoryStatus").textContent = "Loading member inventory…";
  } else if (!inventory) {
    byId("memberInventoryStatus").textContent = `Member inventory not included in this snapshot${backlogOnlyLabel}`;
  } else if (inventory.available) {
    byId("memberInventoryStatus").textContent = inventory.activity
      ? `${members.length} shown · ${groups.length} team group${groups.length === 1 ? "" : "s"} · ${inactiveHidden} inactive hidden · ${withBacklog} with open actions${backlogOnlyLabel}`
      : `${allMembers.length} token-visible members · ${withBacklog} with open actions${backlogOnlyLabel}`;
    const activityTitle = inventory.activity
      ? `Inactive means no observed ${state.data.org} commits, issues, pull requests, reviews, or collected human comments during the last ${inventory.activity.windowDays || 365} days. Unknown activity remains visible.`
      : inventory?.warning || "";
    byId("memberInventoryStatus").title = [activityTitle, inventory.teams?.warning].filter(Boolean).join(" ");
  } else {
    byId("memberInventoryStatus").textContent = `Member inventory unavailable${backlogOnlyLabel}`;
  }

  const empty = byId("membersEmpty");
  if (!members.length) {
    empty.querySelector("strong").textContent = inventory?.available
      ? inactiveHidden
        ? "No recently active members to show."
        : "GitHub returned no visible members."
      : "No member inventory in this snapshot yet.";
    empty.querySelector("span").textContent = inactiveHidden
      ? `${inactiveHidden} member${inactiveHidden === 1 ? " is" : "s are"} temporarily hidden after a year without observed organization activity.`
      : inventory?.warning || "Refresh the backlog once to collect members visible to the GitHub token.";
  }

  const forecastData = state.teamForecasts.data;
  const forecastTeams = sameReport(forecastData, state.data) && forecastData?.timeZone === state.schedule.timezone ? forecastData.teams : [];
  const forecasts = new Map(forecastTeams.map((team) => [team.slug, team]));
  byId("membersGrid").innerHTML = groups.map(({ team, members: groupMembers, score, actions, associatedScore, primaryCount, secondaryCount, severityCounts }, groupIndex) => {
    const orderedMembers = [...groupMembers].sort((left, right) => {
      if (left.relationship !== right.relationship) return left.relationship === "primary" ? -1 : 1;
      const leftScore = backlogByLogin.get(left.member.login.toLowerCase())?.neglectScore || 0;
      const rightScore = backlogByLogin.get(right.member.login.toLowerCase())?.neglectScore || 0;
      return rightScore - leftScore || left.member.login.localeCompare(right.member.login);
    });
    const renderMemberCard = ({ member, relationship }) => {
      const backlog = backlogByLogin.get(member.login.toLowerCase());
      const memberActions = backlog?.items.length || 0;
      const newActions = backlog?.items.filter((item) => item.level === "new").length || 0;
      const memberSeverityCounts = actionSeverityCounts(backlog?.items || []);
      const memberScore = backlog?.neglectScore || 0;
      const selected = state.selectedMemberLogin?.toLowerCase() === member.login.toLowerCase();
      const activityTitle = member.backlogOnly ? "Has open backlog work but was not returned in the visible GitHub organization roster." : member.activity?.lastActivityAt ? `Last observed org activity ${relativeTime(member.activity.lastActivityAt)}` : member.activity?.status === "unknown" ? "Activity unavailable; member kept visible" : "No recent activity date available";
      const classification = memberTeamClassification(member);
      const memberships = [...new Map([classification.primary, ...(classification.memberships || [])]
        .filter((membership) => membership?.slug)
        .map((membership) => [membership.slug, membership])).values()];
      const teamChips = memberships.length
        ? memberships.map((membership) => `<span class="member-team-chip ${membership.slug === classification.primary.slug ? "primary" : ""}">${escapeHtml(membership.name || membership.slug)}</span>`).join("")
        : `<span class="member-team-chip outsource">Outsource</span>`;
      return `<button type="button" class="member-card ${memberActions ? "has-backlog" : "clear"} relationship-${relationship} ${selected ? "selected" : ""}" data-member-login="${escapeHtml(member.login)}" aria-expanded="${selected}" title="${escapeHtml(activityTitle)}">
        <img class="avatar" src="${escapeHtml(member.avatarUrl)}" alt="" loading="lazy">
        <span class="member-identity"><strong>@${escapeHtml(member.login)}</strong><small>${memberActions ? `${memberActions} open action${memberActions === 1 ? "" : "s"}${newActions ? ` · ${newActions} NEW` : ""}` : "No open actions"}</small></span>
        <span class="member-score"><b>${memberScore}</b><small>points</small></span>
        ${severityBreakdownMarkup(memberSeverityCounts, "member-severity-breakdown", `${member.login} pending actions`)}
        <span class="member-team-chips"><span class="member-team-role ${member.backlogOnly ? "is-backlog-only" : `is-${relationship}`}">${member.backlogOnly ? "Not in visible roster" : relationship}</span>${teamChips}</span>
      </button>`;
    };
    const primaryMembers = orderedMembers.filter((entry) => entry.relationship === "primary" && !entry.member.backlogOnly);
    const secondaryMembers = orderedMembers.filter((entry) => entry.relationship === "secondary");
    const backlogOnlyMembers = orderedMembers.filter((entry) => entry.member.backlogOnly);
    const rosterSections = [
      primaryMembers.length ? `<section class="team-roster-section roster-primary"><header><strong>${team.slug === "outsource" ? "On visible roster" : "Primary members"}</strong><span>${primaryMembers.length}</span></header><div class="members-grid">${primaryMembers.map(renderMemberCard).join("")}</div></section>` : "",
      secondaryMembers.length ? `<section class="team-roster-section roster-secondary"><header><strong>Secondary members</strong><span>${secondaryMembers.length}</span></header><div class="members-grid">${secondaryMembers.map(renderMemberCard).join("")}</div></section>` : "",
      backlogOnlyMembers.length ? `<section class="team-roster-section roster-backlog-only"><header><strong>Not in visible roster</strong><span>${backlogOnlyMembers.length}</span></header><div class="members-grid">${backlogOnlyMembers.map(renderMemberCard).join("")}</div></section>` : ""
    ].join("");
    const forecast = forecasts.get(team.slug);
    let forecastMarkup = `<span class="team-trend unavailable"><b>—</b><small>${state.teamForecasts.loading ? "Calculating trend…" : state.teamForecasts.error ? "Trend unavailable" : "Waiting for history"}</small></span>`;
    if (forecast?.forecast?.available) {
      const trend = forecast.forecast;
      const sign = trend.change > 0 ? "+" : "";
      const arrow = trend.direction === "increase" ? "↑" : trend.direction === "decrease" ? "↓" : "→";
      forecastMarkup = `<span class="team-trend ${trend.direction}" title="${escapeHtml(`${trend.method}; ${trend.sampleDays} daily points; R² ${trend.rSquared}`)}"><b>${arrow} ${trend.projectedScore.toLocaleString()}</b><small>7d · ${sign}${trend.change.toLocaleString()} · ${trend.confidence}</small></span>`;
    } else if (forecast) {
      forecastMarkup = `<span class="team-trend unavailable"><b>—</b><small>${forecast.observedDays}d observed · need 3</small></span>`;
    } else if (primaryCount === 0) {
      forecastMarkup = `<span class="team-trend unavailable"><b>—</b><small>Secondary association only</small></span>`;
    }
    const evidenceLabel = team.slug === "outsource"
      ? `${primaryMembers.length + secondaryCount} on visible roster · ${backlogOnlyMembers.length} not in visible roster · ${actions} open action${actions === 1 ? "" : "s"}`
      : `${primaryCount} primary · ${secondaryCount} secondary · ${actions} primary action${actions === 1 ? "" : "s"} · ${associatedScore.toLocaleString()} linked points`;
    const teamSeverityMarkup = severityBreakdownMarkup(severityCounts, "team-severity-breakdown", team.slug === "outsource" ? "Outsource open actions" : `${team.name || team.slug} primary roster`);
    const open = preserveExpandedState ? expandedTeams.has(team.slug) : groupIndex === 0;
    return `<details class="member-team-group" data-team-slug="${escapeHtml(team.slug)}" ${open ? "open" : ""}>
      <summary>
        <span class="team-group-title"><strong>${escapeHtml(team.name || team.slug)}</strong><small>${evidenceLabel}</small>${teamSeverityMarkup}</span>
        <span class="team-group-metrics">
          <span class="team-neglect-total"><b>${score.toLocaleString()}</b><small>${team.slug === "outsource" ? "neglect points" : "primary points"}</small></span>
          ${forecastMarkup}
          <span class="team-member-count"><b>${orderedMembers.length}</b><small>${team.slug === "outsource" ? "accounts" : "linked members"}</small></span>
          <i aria-hidden="true">⌄</i>
        </span>
      </summary>
      <div class="team-rosters">${rosterSections}</div>
    </details>`;
  }).join("");
  renderMemberDetail();
}

function renderMemberDetail() {
  const login = state.selectedMemberLogin;
  const member = (state.data.members || []).find((entry) => entry.login.toLowerCase() === login?.toLowerCase());
  const person = state.data.people.find((entry) => entry.login?.toLowerCase() === login?.toLowerCase());
  if (!member && !person) {
    byId("organizationDirectory").hidden = false;
    byId("personDashboard").hidden = true;
    byId("organizationPage").setAttribute("aria-labelledby", "organizationHeading");
    return false;
  }

  const subjectLogin = member?.login || person.login;
  const subject = {
    id: person?.id || subjectLogin,
    name: member?.name || person?.name || subjectLogin,
    avatarUrl: member?.avatarUrl || person?.avatarUrl || ""
  };
  const items = person?.items || [];
  const score = person?.neglectScore || 0;
  const oldest = items.length ? Math.max(...items.map((item) => item.age)) : null;
  const ghosts = items.filter((item) => item.ghost).length;
  const newActions = items.filter((item) => item.level === "new").length;
  const accountContext = member ? `${state.data.org} member` : isSharedBacklogQueue(person) ? "Shared accountability queue" : "Outsource · not in visible roster";
  byId("memberDetailPerson").innerHTML = `
    ${avatar(subject)}
    <span><strong>@${escapeHtml(subjectLogin)}</strong><small>${escapeHtml(accountContext)} · internal dashboard</small></span>`;
  byId("memberDetailSummary").textContent = items.length
    ? `${subjectLogin} owns ${items.length} open action${items.length === 1 ? "" : "s"}, including ${newActions} NEW in the 7-day grace window, totaling ${score} neglect points. Every item below comes from the deterministic GitHub snapshot.`
    : `${subjectLogin} has no tracked assigned issues, authored pull requests, or unanswered review requests in the current snapshot.`;
  byId("memberDetailScore").textContent = score;
  byId("memberDetailActions").textContent = items.length;
  byId("memberDetailOldest").textContent = oldest === null ? "—" : `${oldest}d`;
  byId("memberDetailGhosts").textContent = ghosts;
  byId("memberUrgencyGroups").innerHTML = memberUrgencyMarkup(items);
  byId("organizationDirectory").hidden = true;
  byId("personDashboard").hidden = false;
  byId("organizationPage").setAttribute("aria-labelledby", "memberDashboardHeading");
  renderPersonHistory();
  return true;
}

function selectMember(login, { historyMode = "replace" } = {}) {
  state.selectedMemberLogin = String(login || "").trim() || null;
  state.personHistory = {
    ...state.personHistory,
    login: state.selectedMemberLogin,
    month: monthInTimeZone(state.schedule.timezone),
    view: "monthly",
    timeZone: state.schedule.timezone,
    data: null,
    loading: Boolean(state.selectedMemberLogin),
    error: null,
    selectedDate: null,
    selectedMetric: "score"
  };
  updatePersonUrl(state.selectedMemberLogin, historyMode);
  if (byId("organizationPage").hidden || byId("organizationPage").dataset.directoryMode !== "members") {
    openMembersPage({ updateHistory: false });
  }
  renderMembers();
  if (state.selectedMemberLogin) loadPersonHistory();
  else loadTeamForecasts();
}

const personHistoryMetrics = ["score", "new", "warn", "crit", "nuke"];

function renderPersonHistoryDayDetail(day, selectedMetric = "score", view = "monthly") {
  const detail = byId("personHistoryDayDetail");
  if (!day?.observed) {
    detail.hidden = true;
    return;
  }
  detail.hidden = false;
  const periodLabel = view === "quarterly" ? `${day.startDate} – ${day.endDate}` : day.date;
  const timing = view === "quarterly"
    ? `${day.observedDays} observed day${day.observedDays === 1 ? "" : "s"}; values are rounded daily averages.`
    : `Latest personal observation that day: ${relativeTime(day.generatedAt)}`;
  detail.innerHTML = `<strong>${escapeHtml(periodLabel)} · ${selectedMetric.toUpperCase()}</strong><span><b>${day[selectedMetric]}</b> ${selectedMetric === "score" ? "neglect points" : `${selectedMetric.toUpperCase()} actions`} · ${day.total} total actions · ${day.ghosts} GHOST</span>${personHistoryMetrics.map((metric) => `<span class="calendar-detail-severity ${metric} ${metric === selectedMetric ? "selected" : ""}"><i></i>${metric.toUpperCase()} ${day[metric]}</span>`).join("")}<small>${escapeHtml(timing)}</small>`;
}

function renderPersonForecast(forecast, { loading = false } = {}) {
  const card = byId("personForecastCard");
  const score = byId("memberForecastScore");
  const change = byId("memberForecastChange");
  if (loading) {
    card.dataset.direction = "unknown";
    byId("personForecastTitle").textContent = "Loading daily history…";
    byId("personForecastDetail").textContent = "The projection will appear as soon as this member’s observations are ready.";
    byId("personForecastMethod").textContent = "Calculating from saved daily data.";
    score.textContent = "…";
    change.textContent = "Loading projection";
    return;
  }
  if (!forecast?.available) {
    card.dataset.direction = "unknown";
    byId("personForecastTitle").textContent = "Waiting for enough history";
    byId("personForecastDetail").textContent = forecast?.reason || "The forecast needs at least three observed days.";
    byId("personForecastMethod").textContent = `${forecast?.sampleDays || 0} observed day${forecast?.sampleDays === 1 ? "" : "s"}.`;
    score.textContent = "—";
    change.textContent = "Collecting history";
    return;
  }
  const sign = forecast.change > 0 ? "+" : "";
  const directionLabel = forecast.direction === "increase" ? "Likely increasing" : forecast.direction === "decrease" ? "Likely decreasing" : "Likely stable";
  card.dataset.direction = forecast.direction;
  byId("personForecastTitle").textContent = `${directionLabel} · ${sign}${forecast.change} points`;
  byId("personForecastDetail").textContent = `If the recent slope continues, the score moves from ${forecast.currentScore} to about ${forecast.projectedScore} over the next ${forecast.horizonDays} days.`;
  byId("personForecastMethod").textContent = `${forecast.method} · ${forecast.sampleDays} daily points · ${forecast.confidence} confidence (R² ${forecast.rSquared}).`;
  score.textContent = forecast.projectedScore;
  change.textContent = `${sign}${forecast.change} points · ${forecast.confidence} confidence`;
}

function renderPersonHistoryMatrix(entries, history, today, quarterly = false) {
  const header = `<span class="matrix-corner">Metric</span>${entries.map((entry) => {
    const date = quarterly ? entry.startDate : entry.date;
    const label = quarterly ? `W${entry.index}` : Number(date.slice(-2));
    const title = quarterly ? `${entry.startDate} – ${entry.endDate}` : date;
    return `<span class="matrix-day-head ${date === today ? "today" : ""}" title="${escapeHtml(title)}">${label}</span>`;
  }).join("")}`;
  const rows = personHistoryMetrics.map((metric) => {
    const maximum = Math.max(0, ...entries.filter((entry) => entry.observed).map((entry) => entry[metric]));
    const cells = entries.map((entry) => {
      const date = quarterly ? entry.startDate : entry.date;
      if (!entry.observed) return `<span class="matrix-cell missing ${date > today ? "future" : ""}" role="gridcell" aria-label="${escapeHtml(date)}: no snapshot">—</span>`;
      const value = entry[metric];
      const selected = history.selectedDate === date && history.selectedMetric === metric;
      const label = quarterly
        ? `${entry.startDate} to ${entry.endDate}: daily average ${value} ${metric === "score" ? "neglect points" : `${metric} actions`}`
        : `${date}: ${value} ${metric === "score" ? "neglect points" : `${metric} actions`}`;
      return `<button type="button" class="matrix-cell observed ${metric === "score" ? "score-cell" : ""} heat-${calendarIntensity(value, maximum)} ${selected ? "selected" : ""} ${date === today ? "today" : ""}" data-person-history-date="${date}" data-person-history-metric="${metric}" role="gridcell" aria-pressed="${selected}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${value}</button>`;
    }).join("");
    return `<span class="matrix-row-label ${metric}"><i></i>${metric.toUpperCase()}</span>${cells}`;
  }).join("");
  return header + rows;
}

function renderPersonHistory() {
  const history = state.personHistory;
  const root = byId("personHistoryHeatmapDays");
  const panel = root.closest(".person-history-panel");
  const loading = Boolean(history.loading);
  byId("personHistoryLoading").hidden = !loading;
  byId("personHistoryLoadingTitle").textContent = `Loading @${history.login || state.selectedMemberLogin || "member"} history`;
  panel.setAttribute("aria-busy", String(loading));
  all("[data-person-history-view]").forEach((button) => button.classList.toggle("active", button.dataset.personHistoryView === history.view));
  byId("personHistoryMonthLabel").textContent = calendarPeriodLabel(history.month, history.view, history.timeZone);
  byId("personHistoryPreviousMonth").disabled = loading;
  byId("personHistoryNextMonth").disabled = loading || calendarPeriodMonth(history.month, history.view) >= calendarPeriodMonth(monthInTimeZone(history.timeZone), history.view);
  byId("personHistoryHeading").textContent = history.view === "yearly" ? "Yearly personal score heat map" : history.view === "quarterly" ? "Quarterly weekly score and severity" : "Score and severity heat map";
  root.classList.toggle("yearly-calendar-matrix", history.view === "yearly");
  root.classList.toggle("calendar-matrix", history.view !== "yearly");
  root.classList.toggle("person-history-matrix", history.view !== "yearly");
  root.setAttribute("aria-label", history.view === "yearly" ? "Personal daily neglect score by week and weekday" : history.view === "quarterly" ? "Personal weekly average score and severity" : "Personal score and severity by day");
  if (history.loading && !history.data) {
    byId("personHistoryStatus").textContent = `Loading ${history.view} personal observations…`;
    byId("personDashboardUpdated").textContent = "Loading history…";
    const columns = history.view === "quarterly" ? 14 : 31;
    root.style.setProperty("--calendar-days", columns);
    root.innerHTML = history.view === "yearly"
      ? `<span class="year-calendar-loading"><i class="loading-spinner"></i> Loading personal yearly history…</span>`
      : `<span class="matrix-corner">Metric</span>${Array.from({ length: columns }, (_, index) => `<span class="matrix-day-head">${history.view === "quarterly" ? `W${index + 1}` : index + 1}</span>`).join("")}${personHistoryMetrics.map((metric) => `<span class="matrix-row-label ${metric}"><i></i>${metric.toUpperCase()}</span>${Array.from({ length: columns }, () => `<span class="matrix-cell loading" aria-hidden="true"></span>`).join("")}`).join("")}`;
    byId("personHistoryDayDetail").hidden = true;
    renderPersonForecast(null, { loading: true });
    return;
  }
  if (history.error || !history.data) {
    byId("personHistoryStatus").textContent = history.error || "No personal history is available yet.";
    root.innerHTML = "";
    byId("personHistoryDayDetail").hidden = true;
    renderPersonForecast(null);
    return;
  }
  const report = history.data;
  byId("personHistoryStatus").textContent = history.view === "yearly"
    ? `${report.observedDays} observed day${report.observedDays === 1 ? "" : "s"} · each square is this member's daily neglect score · ${report.timeZone}`
    : history.view === "quarterly"
      ? `${report.observedDays} observed day${report.observedDays === 1 ? "" : "s"} · each week is the rounded daily average · ${report.timeZone}`
      : `${report.observedDays} observed day${report.observedDays === 1 ? "" : "s"} · latest snapshot per day · ${report.timeZone}`;
  byId("personDashboardUpdated").textContent = report.latestGeneratedAt ? `History updated ${relativeTime(report.latestGeneratedAt)}` : "No observations yet";
  const today = dateInTimeZone(report.timeZone);
  const entries = history.view === "quarterly" ? report.weeks : report.days;
  const selectedEntry = entries.find((entry) => (entry.date || entry.startDate) === history.selectedDate && entry.observed)
    || [...entries].reverse().find((entry) => entry.observed);
  history.selectedDate = selectedEntry ? selectedEntry.date || selectedEntry.startDate : null;
  history.selectedMetric = history.view === "yearly" ? "score" : personHistoryMetrics.includes(history.selectedMetric) ? history.selectedMetric : "score";
  if (history.view === "yearly") {
    root.innerHTML = renderYearlyCalendar(report, history, today, {
      root,
      dateAttribute: "data-person-history-date",
      metricAttribute: "data-person-history-metric"
    });
  } else {
    root.style.setProperty("--calendar-days", entries.length);
    root.innerHTML = renderPersonHistoryMatrix(entries, history, today, history.view === "quarterly");
  }
  renderPersonHistoryDayDetail(selectedEntry, history.selectedMetric, history.view);
  renderPersonForecast(report.forecast);
}

async function loadPersonHistory({ login = state.selectedMemberLogin, month = state.personHistory.month, view = state.personHistory.view, timeZone = state.schedule.timezone, org = state.org } = {}) {
  if (!login || !org) return;
  month = calendarPeriodMonth(month, view);
  const loadingStartedAt = Date.now();
  const requestKey = `${org.toLowerCase()}:${login.toLowerCase()}:${month}:${view}:${timeZone}`;
  state.personHistory = { ...state.personHistory, login, month, view, timeZone, data: null, loading: true, error: null };
  renderPersonHistory();
  try {
    const query = new URLSearchParams({ org, login, month, view, timezone: timeZone });
    const response = await fetch(`/api/snapshot/person-history?${query}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not load personal backlog history.");
    const activeKey = `${state.org.toLowerCase()}:${String(state.selectedMemberLogin || "").toLowerCase()}:${state.personHistory.month}:${state.personHistory.view}:${state.personHistory.timeZone}`;
    if (activeKey !== requestKey) return;
    await wait(Math.max(0, 450 - (Date.now() - loadingStartedAt)));
    const currentKey = `${state.org.toLowerCase()}:${String(state.selectedMemberLogin || "").toLowerCase()}:${state.personHistory.month}:${state.personHistory.view}:${state.personHistory.timeZone}`;
    if (currentKey !== requestKey) return;
    state.personHistory = { ...state.personHistory, data, loading: false, error: null, selectedDate: null };
  } catch (error) {
    const activeKey = `${state.org.toLowerCase()}:${String(state.selectedMemberLogin || "").toLowerCase()}:${state.personHistory.month}:${state.personHistory.view}:${state.personHistory.timeZone}`;
    if (activeKey !== requestKey) return;
    await wait(Math.max(0, 450 - (Date.now() - loadingStartedAt)));
    const currentKey = `${state.org.toLowerCase()}:${String(state.selectedMemberLogin || "").toLowerCase()}:${state.personHistory.month}:${state.personHistory.view}:${state.personHistory.timeZone}`;
    if (currentKey !== requestKey) return;
    state.personHistory = { ...state.personHistory, data: null, loading: false, error: error.message };
  }
  renderPersonHistory();
}

function changePersonHistoryPeriod(offset) {
  const [year, month] = state.personHistory.month.split("-").map(Number);
  const step = state.personHistory.view === "yearly" ? 12 : state.personHistory.view === "quarterly" ? 3 : 1;
  const next = new Date(Date.UTC(year, month - 1 + offset * step, 1));
  loadPersonHistory({ month: `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}` });
}

const severityOrder = { new: 0, warn: 1, crit: 2, nuke: 3 };
const testHealthOrder = { "no-tests": 3, "present-but-not-running": 2, "runs-in-CI": 1 };

function repositoryInventory() {
  const healthRepositories = state.testHealth?.org?.toLowerCase() === state.data.org?.toLowerCase()
    ? state.testHealth.repositories || []
    : [];
  const healthByRepository = new Map(healthRepositories.map((repo) => [repo.repository.toLowerCase(), repo]));
  const securityImages = state.containerSecurity?.org?.toLowerCase() === state.data.org?.toLowerCase()
    ? state.containerSecurity.images || []
    : [];
  const actionsByRepository = new Map();
  for (const person of state.data.people || []) {
    for (const item of person.items || []) {
      const key = item.repository.toLowerCase();
      if (!actionsByRepository.has(key)) actionsByRepository.set(key, []);
      actionsByRepository.get(key).push({ ...item, owner: person.name, ownerLogin: person.login });
    }
  }

  return (state.data.repositories || []).map((repository) => {
    const actions = actionsByRepository.get(repository.fullName.toLowerCase()) || [];
    const uniqueItems = [...new Map(actions.map((item) => [`${item.repository}#${item.number}`, item])).values()];
    const health = healthByRepository.get(repository.fullName.toLowerCase()) || null;
    const repositorySecurityImages = securityImages.filter((image) =>
      image.repository?.toLowerCase() === repository.fullName.toLowerCase()
      || (!image.repository && image.packageName?.toLowerCase() === repository.name.toLowerCase()));
    const security = repositorySecurityImages.reduce((worst, image) =>
      containerRiskOrder[image.risk] > containerRiskOrder[worst?.risk || "unknown"] ? image : worst, null);
    return {
      ...repository,
      actions,
      uniqueItems,
      actionCount: actions.length,
      workItemCount: uniqueItems.length,
      neglectScore: actions.reduce((sum, item) => sum + Number(item.score || 0), 0),
      worstLevel: uniqueItems.reduce((worst, item) => severityOrder[item.level] > severityOrder[worst] ? item.level : worst, "new"),
      health,
      security,
      securityImages: repositorySecurityImages
    };
  });
}

function closeSearch({ clear = false } = {}) {
  const input = byId("searchInput");
  const results = byId("searchResults");
  if (clear) {
    input.value = "";
    state.search = "";
  }
  results.hidden = true;
  input.setAttribute("aria-expanded", "false");
}

function renderSearchResults() {
  const input = byId("searchInput");
  const panel = byId("searchResults");
  const query = state.search.trim();
  if (!query) {
    closeSearch();
    return;
  }

  const results = searchDashboard({
    members: state.data.members || [],
    people: state.data.people || [],
    repositories: repositoryInventory()
  }, query);
  const group = (label, entries) => entries.length
    ? `<section class="search-result-group"><span class="search-result-label">${label}</span>${entries.join("")}</section>`
    : "";
  const people = results.people.map((person) => `
    <button type="button" class="search-result" data-search-person="${escapeHtml(person.login)}">
      <span class="search-result-icon">${escapeHtml(initials(person.login))}</span>
      <span class="search-result-copy"><strong>@${escapeHtml(person.login)}</strong><small>${escapeHtml(person.name)} · ${person.actionCount} open action${person.actionCount === 1 ? "" : "s"}</small></span>
      <span class="search-result-meta">${person.neglectScore} pts</span>
    </button>`);
  const repositories = results.repositories.map((repository) => `
    <button type="button" class="search-result" data-search-repository="${escapeHtml(repository.fullName)}">
      <span class="search-result-icon">▦</span>
      <span class="search-result-copy"><strong>${escapeHtml(repository.name || repository.fullName)}</strong><small>${escapeHtml(repository.fullName)} · ${escapeHtml(repository.language || "language unknown")}</small></span>
      <span class="search-result-meta">${repository.workItemCount || 0} items</span>
    </button>`);
  const items = results.items.map((item) => `
    <a class="search-result" data-search-item href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">
      <span class="search-result-icon item">${escapeHtml(String(item.level || "item").slice(0, 1).toUpperCase())}</span>
      <span class="search-result-copy"><strong>${escapeHtml(item.title)}</strong><small>${escapeHtml(item.repository)}#${escapeHtml(item.number)} · ${escapeHtml(item.owners.map((owner) => `@${owner}`).join(", ") || "unowned")}</small></span>
      <span class="search-result-meta">${item.age}d · ${item.score} pts ↗</span>
    </a>`);

  panel.innerHTML = `
    <div class="search-results-head"><strong>Search results</strong><span>${results.total} match${results.total === 1 ? "" : "es"}</span></div>
    ${results.total
      ? group("People", people) + group("Repositories", repositories) + group("Open work", items)
      : `<div class="search-result-empty"><strong>No matches found</strong><span>Try a GitHub login, repository, item number, or title.</span></div>`}`;
  panel.hidden = false;
  input.setAttribute("aria-expanded", "true");
}

function openRepositoryDetail(fullName) {
  state.selectedRepository = fullName;
  renderRepositories();
  const dialog = byId("repositoryDetailDialog");
  if (!dialog.open) dialog.showModal();
}

function repositoryStatus(repo) {
  if (repo.disabled) return "Disabled";
  if (repo.archived) return "Archived";
  if (repo.fork) return "Fork";
  return "Active";
}

function repositoryPolicyLabel(repo) {
  if (repo.policy?.tier === "zero") return "ZERO tolerance";
  if (repo.policy?.tier === "lenient") return "Lenient";
  return "Standard";
}

function repositoryAdminLabel(repo) {
  const admin = repo.ownership?.admin;
  if (!admin) return "Pending";
  if (admin.status === "single") return `@${admin.candidates[0].login}`;
  if (admin.status === "multiple") return `${admin.candidates.length} admins`;
  if (admin.status === "none") return "No repo admin";
  return "Admin unavailable";
}

function repositoryTeamLabel(repo) {
  const teams = repo.ownership?.teams;
  if (!teams) return "Refresh to collect ownership";
  if (teams.teams.length) {
    const primary = teams.teams[0].name || teams.teams[0].slug;
    return teams.teams.length > 1 ? `${primary} +${teams.teams.length - 1}` : primary;
  }
  return teams.status === "none" ? "No visible team" : "Teams unavailable";
}

function repositoryOwnershipCell(repo) {
  const stateClass = repo.ownership?.admin?.status || "pending";
  return `<span class="repo-ownership ${escapeHtml(stateClass)}"><strong>${escapeHtml(repositoryAdminLabel(repo))}</strong><small>${escapeHtml(repositoryTeamLabel(repo))}</small></span>`;
}

function repositoryOwnershipDetail(repo) {
  const ownership = repo.ownership;
  if (!ownership) {
    return `<section class="repository-ownership-detail"><strong>GitHub access ownership</strong><p>Pending ownership refresh.</p><small>This snapshot predates repository admin and team collection.</small></section>`;
  }
  const admins = ownership.admin.candidates || [];
  const teams = ownership.teams.teams || [];
  const adminText = admins.length
    ? admins.map((entry) => `@${entry.login}`).join(" · ")
    : ownership.admin.status === "none"
      ? "No direct admin candidate returned"
      : ownership.admin.failure?.message || "Admin evidence unavailable";
  const teamText = teams.length
    ? teams.map((entry) => `${entry.name || entry.slug} (${entry.permission})`).join(" · ")
    : ownership.teams.status === "none"
      ? "No visible team assignment"
      : "Team evidence unavailable";
  const completeness = ownership.teams.evidenceComplete
    ? "All token-visible team mappings were collected."
    : "Team evidence is partial; known mappings are shown.";
  return `<section class="repository-ownership-detail"><strong>GitHub access ownership</strong><p><b>Repo admin:</b> ${escapeHtml(adminText)}</p><p><b>Teams:</b> ${escapeHtml(teamText)}</p><small>${escapeHtml(completeness)} Access is evidence, not an inferred business owner.</small></section>`;
}

function visibleRepositories() {
  return repositoryInventory().filter((repo) => {
    if (state.repositoryFilter === "active" && (repo.archived || repo.disabled)) return false;
    if (state.repositoryFilter === "attention" && repo.workItemCount === 0) return false;
    if (state.repositoryFilter === "archived" && !repo.archived) return false;
    return true;
  }).sort((a, b) => {
    if (state.repositorySort === "neglect") return b.neglectScore - a.neglectScore || b.workItemCount - a.workItemCount || a.fullName.localeCompare(b.fullName);
    if (state.repositorySort === "work") return b.workItemCount - a.workItemCount || b.neglectScore - a.neglectScore || a.fullName.localeCompare(b.fullName);
    if (state.repositorySort === "tests") return (testHealthOrder[b.health?.classification] || 0) - (testHealthOrder[a.health?.classification] || 0) || a.fullName.localeCompare(b.fullName);
    if (state.repositorySort === "security") return containerRiskOrder[b.security?.risk || "unknown"] - containerRiskOrder[a.security?.risk || "unknown"] || a.fullName.localeCompare(b.fullName);
    return a.fullName.localeCompare(b.fullName);
  });
}

function repositoryHealthBadge(repo) {
  if (!repo.health) return `<span class="repo-health unknown">Pending audit</span>`;
  return `<span class="repo-health ${escapeHtml(repo.health.classification)}">${escapeHtml(classificationLabel(repo.health.classification))}</span>`;
}

function repositorySecurityBadge(repo) {
  if (!repo.security) return containerRiskBadge("unknown", "No scanned GHCR package was deterministically linked to this repository.");
  const count = repo.securityImages.length;
  const title = `${count} linked image${count === 1 ? "" : "s"}; worst result ${containerRiskLabel(repo.security.risk)}.`;
  return containerRiskBadge(repo.security.risk, title);
}

function renderRepositoryDetail(repositories) {
  const detail = byId("repositoryDetail");
  const repo = repositories.find((entry) => entry.fullName === state.selectedRepository)
    || repositoryInventory().find((entry) => entry.fullName === state.selectedRepository);
  if (!repo) {
    detail.hidden = true;
    detail.innerHTML = "";
    if (byId("repositoryDetailDialog").open) byId("repositoryDetailDialog").close();
    return;
  }
  const health = repo.health;
  const items = [...repo.uniqueItems].sort((a, b) => b.score - a.score || b.age - a.age);
  const suites = health?.tests?.suites || {};
  const suiteText = Object.entries(suites).filter(([, count]) => count).map(([name, count]) => `${name} ${count}`).join(" · ") || "No matched tests";
  const securityImages = repo.securityImages || [];
  const securityText = securityImages.length
    ? securityImages.map((image) => `${image.packageName}: ${containerRiskLabel(image.risk)} (${Number(image.counts?.CRITICAL || 0)} critical, ${Number(image.counts?.HIGH || 0)} high)`).join(" · ")
    : "No GHCR package was linked by GitHub repository metadata or exact package-name fallback.";
  detail.innerHTML = `
    <div class="repository-detail-head">
      <div><span>REPOSITORY DETAIL</span><h3>${escapeHtml(repo.fullName)}</h3><p>${escapeHtml(repo.language || "Language unknown")} · ${escapeHtml(repo.defaultBranch || "default branch unknown")} · ${escapeHtml(repo.visibility || "visibility unknown")}</p></div>
      <button type="button" data-close-repository aria-label="Close repository detail">×</button>
    </div>
    <div class="repository-detail-metrics">
      <div><small>Unique work</small><strong>${repo.workItemCount}</strong></div>
      <div><small>Accountability actions</small><strong>${repo.actionCount}</strong></div>
      <div><small>Neglect score</small><strong>${repo.neglectScore}</strong></div>
      <div><small>Tests found</small><strong>${health?.tests?.fileCount ?? "—"}</strong></div>
    </div>
    <div class="repository-detail-body">
      <section><strong>Repository state</strong><p>${escapeHtml(repositoryStatus(repo))} · ${escapeHtml(repositoryPolicyLabel(repo))}${repo.fork ? " · fork" : ""}</p><a href="${escapeHtml(repo.url)}" target="_blank" rel="noreferrer">Open repository on GitHub ↗</a></section>
      ${repositoryOwnershipDetail(repo)}
      <section><strong>Test and CI evidence</strong><p>${repositoryHealthBadge(repo)} ${escapeHtml(suiteText)}</p><small>${escapeHtml((health?.reasons || []).join(" ") || "A complete test-health audit has not been joined yet.")}</small></section>
      <section><strong>Container security</strong><p>${repositorySecurityBadge(repo)}</p><small>${escapeHtml(securityText)}</small></section>
      <section class="repository-work"><strong>Highest-priority open work · ${items.length}</strong>${items.length ? items.slice(0, 5).map((item) => `<div><span>${severityBadge(item.level)} <b>${escapeHtml(item.repository)}#${item.number}</b> ${escapeHtml(item.title)}</span><small>${item.age}d · ${item.score} pts</small></div>`).join("") : `<p>No tracked open work. A rare and beautiful condition.</p>`}</section>
    </div>`;
  detail.hidden = false;
}

function renderRepositories() {
  const inventory = repositoryInventory();
  const repositories = visibleRepositories();
  byId("repositoryCount").textContent = inventory.length;
  byId("activeRepositoryCount").textContent = inventory.filter((repo) => !repo.archived && !repo.disabled).length;
  byId("privateRepositoryCount").textContent = inventory.filter((repo) => repo.visibility === "private").length;
  byId("repositoryAttentionCount").textContent = inventory.filter((repo) => repo.workItemCount > 0).length;
  byId("archivedRepositoryCount").textContent = inventory.filter((repo) => repo.archived).length;
  byId("repositoryListWrap").hidden = repositories.length === 0;
  byId("repositoriesEmpty").hidden = repositories.length !== 0;
  if (!repositories.length) {
    byId("repositoriesEmpty").querySelector("strong").textContent = inventory.length ? "No repositories match this view." : "No repository inventory in this snapshot yet.";
    byId("repositoriesEmpty").querySelector("span").textContent = inventory.length ? "Select another repository filter." : "Refresh the organization to collect every repository visible to the GitHub token.";
  }
  byId("repositoryRows").innerHTML = repositories.map((repo) => `
    <tr class="${state.selectedRepository === repo.fullName ? "selected" : ""}">
      <td><a class="repository-name-link" href="${escapeHtml(repo.url || `https://github.com/${repo.fullName}`)}" target="_blank" rel="noopener noreferrer" aria-label="Open ${escapeHtml(repo.fullName)} on GitHub"><strong>${escapeHtml(repo.name)}</strong><small>${escapeHtml(repo.fullName)}</small></a></td>
      <td>${repositoryOwnershipCell(repo)}</td>
      <td><span class="repo-status ${repositoryStatus(repo).toLowerCase()}">${escapeHtml(repositoryStatus(repo))}</span><small class="repo-visibility">${escapeHtml(repo.visibility || "unknown")}${repo.fork ? " · fork" : ""}</small></td>
      <td>${escapeHtml(repo.language || "—")}</td>
      <td><span class="repo-policy ${escapeHtml(repo.policy?.tier || "standard")}">${escapeHtml(repositoryPolicyLabel(repo))}</span></td>
      <td><strong>${repo.workItemCount}</strong><small>${repo.actionCount} actions</small></td>
      <td><strong class="repo-score">${repo.neglectScore}</strong></td>
      <td>${repositoryHealthBadge(repo)}</td>
      <td>${repositorySecurityBadge(repo)}</td>
      <td><button type="button" class="repository-expand" data-repository-name="${escapeHtml(repo.fullName)}" aria-label="Open ${escapeHtml(repo.fullName)} detail popup">→</button></td>
    </tr>`).join("");
  renderRepositoryDetail(repositories);
}

function renderCalendarDayDetail(day, selectedSeverity, view = "monthly") {
  const detail = byId("calendarDayDetail");
  if (!day?.observed) {
    detail.hidden = true;
    return;
  }
  const scoreSelected = view === "yearly" || selectedSeverity === "score";
  const severity = calendarSeverities.includes(selectedSeverity) ? selectedSeverity : "nuke";
  const periodLabel = view === "quarterly" ? `${day.startDate} – ${day.endDate}` : day.date;
  const primaryLabel = scoreSelected ? "NEGLECT SCORE" : severity.toUpperCase();
  const primaryValue = scoreSelected ? `${day.score} points` : `${day[severity]} ${severity.toUpperCase()} actions`;
  const timing = view === "quarterly"
    ? `${day.observedDays} observed day${day.observedDays === 1 ? "" : "s"}; values are rounded daily averages.`
    : `Latest snapshot that day: ${relativeTime(day.generatedAt)}`;
  detail.innerHTML = `<strong>${escapeHtml(periodLabel)} · ${primaryLabel}</strong><span><b>${primaryValue}</b> · ${day.total} total actions${scoreSelected ? "" : ` · ${day.score} neglect points`}</span>${calendarSeverities.map((entry) => `<span class="calendar-detail-severity ${entry} ${!scoreSelected && entry === severity ? "selected" : ""}"><i></i>${entry.toUpperCase()} ${day[entry]}</span>`).join("")}<small>${escapeHtml(timing)}</small>`;
  detail.hidden = false;
}

function renderOrganizationForecast() {
  const root = byId("orgScoreForecast");
  const score = byId("orgForecastScore");
  const detail = byId("orgForecastChange");
  const confidence = byId("orgForecastConfidence");
  const forecast = state.backlogCalendar.data?.forecast;
  if (!forecast?.available) {
    root.dataset.direction = "unknown";
    root.title = "The deterministic projection requires at least three observed days.";
    score.textContent = "—";
    detail.textContent = state.backlogCalendar.loading
      ? "Collecting daily history"
      : `${forecast?.sampleDays || 0} observed day${forecast?.sampleDays === 1 ? "" : "s"} · need at least 3`;
    confidence.textContent = "Forecast unavailable";
    return;
  }
  const sign = forecast.change > 0 ? "+" : "";
  const directionIcon = forecast.direction === "increase" ? "↑" : forecast.direction === "decrease" ? "↓" : "→";
  const direction = forecast.direction === "increase" ? "increase" : forecast.direction === "decrease" ? "decrease" : "stable";
  root.dataset.direction = forecast.direction;
  root.title = `${forecast.method}; ${forecast.sampleDays} daily points; slope ${forecast.slopePerDay} points/day; R² ${forecast.rSquared}.`;
  score.textContent = forecast.projectedScore.toLocaleString();
  detail.textContent = `${directionIcon} ${sign}${forecast.change.toLocaleString()} points · ${direction}`;
  confidence.textContent = `${forecast.confidence} confidence`;
}

function renderSeverityCalendar(entries, calendar, today, quarterly = false) {
  const maximum = Math.max(0, ...entries.filter((entry) => entry.observed).flatMap((entry) => calendarSeverities.map((severity) => entry[severity])));
  const header = entries.map((entry) => {
    const date = quarterly ? entry.startDate : entry.date;
    const label = quarterly ? `W${entry.index}` : Number(date.slice(-2));
    const title = quarterly ? `${entry.startDate} – ${entry.endDate}` : date;
    return `<span class="matrix-day-head ${date === today ? "today" : ""}" title="${escapeHtml(title)}">${label}</span>`;
  }).join("");
  const rows = calendarSeverities.map((severity) => {
    const cells = entries.map((entry) => {
      const date = quarterly ? entry.startDate : entry.date;
      const future = date > today;
      if (!entry.observed) return `<span class="matrix-cell missing ${future ? "future" : ""}" role="gridcell" aria-label="${escapeHtml(date)}: ${future ? "upcoming period" : "no collected snapshot"}">—</span>`;
      const selected = calendar.selectedDate === date && calendar.selectedSeverity === severity;
      const value = entry[severity];
      const description = quarterly
        ? `${entry.startDate} to ${entry.endDate}: daily average ${value} ${severity.toUpperCase()} actions; ${entry.observedDays} observed days`
        : `${date}: ${value} ${severity.toUpperCase()} actions; ${entry.total} total actions; ${entry.score} neglect points`;
      return `<button type="button" class="matrix-cell observed heat-${calendarIntensity(value, maximum)} ${selected ? "selected" : ""} ${date === today ? "today" : ""}" data-calendar-date="${date}" data-calendar-severity="${severity}" role="gridcell" aria-pressed="${selected}" aria-label="${escapeHtml(description)}" title="${escapeHtml(description)}">${value}</button>`;
    }).join("");
    return `<span class="matrix-row-label ${severity}" role="rowheader"><i></i>${severity.toUpperCase()}</span>${cells}`;
  }).join("");
  return `<span class="matrix-corner">Severity</span>${header}${rows}`;
}

function renderBacklogCalendar() {
  const calendar = state.backlogCalendar;
  const daysRoot = byId("calendarHeatmapDays");
  renderOrganizationForecast();
  if (!daysRoot) return;
  all("[data-calendar-view]").forEach((button) => button.classList.toggle("active", button.dataset.calendarView === calendar.view));
  byId("calendarMonthLabel").textContent = calendarPeriodLabel(calendar.month, calendar.view, calendar.timeZone);
  byId("calendarNextMonth").disabled = calendarPeriodMonth(calendar.month, calendar.view) >= calendarPeriodMonth(monthInTimeZone(calendar.timeZone), calendar.view);
  byId("neglectHeatmapHeading").textContent = calendar.view === "yearly" ? "Yearly neglect score heat map" : calendar.view === "quarterly" ? "Quarterly weekly severity heat map" : "Monthly severity heat map";
  daysRoot.classList.toggle("yearly-calendar-matrix", calendar.view === "yearly");
  daysRoot.classList.toggle("calendar-matrix", calendar.view !== "yearly");
  daysRoot.setAttribute("aria-label", calendar.view === "yearly" ? "Daily neglect score by week and weekday" : calendar.view === "quarterly" ? "Weekly average severity by quarter" : "Severity by day of month");

  if (calendar.loading && !calendar.data) {
    byId("calendarHeatmapStatus").textContent = `Loading ${calendar.view} observations…`;
    const columns = calendar.view === "quarterly" ? 14 : 31;
    daysRoot.style.setProperty("--calendar-days", columns);
    daysRoot.innerHTML = calendar.view === "yearly"
      ? `<span class="year-calendar-loading"><i class="loading-spinner"></i> Loading yearly history…</span>`
      : `<span class="matrix-corner">Severity</span>${Array.from({ length: columns }, (_, index) => `<span class="matrix-day-head">${calendar.view === "quarterly" ? `W${index + 1}` : index + 1}</span>`).join("")}${calendarSeverities.map((severity) => `<span class="matrix-row-label ${severity}"><i></i>${severity.toUpperCase()}</span>${Array.from({ length: columns }, () => `<span class="matrix-cell loading" aria-hidden="true"></span>`).join("")}`).join("")}`;
    renderCalendarDayDetail(null);
    return;
  }
  if (calendar.error) {
    byId("calendarHeatmapStatus").textContent = calendar.error;
    daysRoot.innerHTML = "";
    renderCalendarDayDetail(null);
    return;
  }

  const report = calendar.data;
  if (!report) return;
  byId("calendarHeatmapStatus").textContent = calendar.view === "yearly"
    ? `${report.observedDays} observed day${report.observedDays === 1 ? "" : "s"} · each square is that day's neglect score · ${report.timeZone}`
    : calendar.view === "quarterly"
      ? `${report.observedDays} observed day${report.observedDays === 1 ? "" : "s"} · each week is the rounded daily average · ${report.timeZone}`
      : `${report.observedDays} observed day${report.observedDays === 1 ? "" : "s"} · each cell is that severity's action count · ${report.timeZone}`;
  byId("calendarLegendLow").textContent = calendar.view === "yearly" ? "Lower score" : "Fewer actions";
  byId("calendarLegendHigh").textContent = calendar.view === "yearly" ? "Higher score" : "More actions";
  const today = dateInTimeZone(report.timeZone);
  const entries = calendar.view === "quarterly" ? report.weeks : report.days;
  const selectedEntry = entries.find((entry) => (entry.date || entry.startDate) === calendar.selectedDate && entry.observed)
    || [...entries].reverse().find((entry) => entry.observed);
  calendar.selectedDate = selectedEntry ? selectedEntry.date || selectedEntry.startDate : null;
  calendar.selectedSeverity = calendar.view === "yearly" ? "score" : calendarSeverities.includes(calendar.selectedSeverity) ? calendar.selectedSeverity : "nuke";
  if (calendar.view === "yearly") {
    daysRoot.innerHTML = renderYearlyCalendar(report, calendar, today);
  } else {
    daysRoot.style.setProperty("--calendar-days", entries.length);
    daysRoot.innerHTML = renderSeverityCalendar(entries, calendar, today, calendar.view === "quarterly");
  }
  renderCalendarDayDetail(selectedEntry, calendar.selectedSeverity, calendar.view);
}

async function loadBacklogCalendar({ month = state.backlogCalendar.month, view = state.backlogCalendar.view, timeZone = state.schedule.timezone, org = state.org } = {}) {
  month = calendarPeriodMonth(month, view);
  const currentData = state.backlogCalendar.data;
  const data = currentData?.month === month && currentData?.view === view && currentData?.timeZone === timeZone ? currentData : null;
  state.backlogCalendar = { ...state.backlogCalendar, month, view, timeZone, data, loading: true, error: null, selectedDate: null, selectedSeverity: null };
  renderBacklogCalendar();
  if (!org) {
    state.backlogCalendar = { ...state.backlogCalendar, loading: false, data: null, error: "Add an organization to collect daily backlog history." };
    renderBacklogCalendar();
    return;
  }
  const requested = { month, view, timeZone, org };
  try {
    const query = new URLSearchParams({ org, month, view, timezone: timeZone });
    const response = await fetch(`/api/snapshot/calendar?${query}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not load backlog calendar history.");
    if (state.backlogCalendar.month !== requested.month || state.backlogCalendar.view !== requested.view || state.backlogCalendar.timeZone !== requested.timeZone || state.org !== requested.org) return;
    state.backlogCalendar = { ...state.backlogCalendar, data, loading: false, error: null };
  } catch (error) {
    state.backlogCalendar = { ...state.backlogCalendar, data: null, loading: false, error: error.message };
  }
  renderBacklogCalendar();
}

async function loadTeamForecasts({ org = state.org || state.data.org, timeZone = state.schedule.timezone } = {}) {
  const page = byId("organizationPage");
  if (page.hidden || page.dataset.directoryMode !== "members" || state.selectedMemberLogin || !state.data.generatedAt) return null;
  if (state.data.org?.toLowerCase() !== org?.toLowerCase()) return null;
  const key = JSON.stringify([org.toLowerCase(), timeZone, state.data.generatedAt, state.data.teamPreferencesUpdatedAt || null]);
  if (state.teamForecasts.key === key && !state.teamForecasts.error) return state.teamForecasts.data;
  const request = { key, data: null, loading: true, error: null };
  state.teamForecasts = request;
  renderMembers();
  try {
    const response = await fetch(`/api/snapshot/team-forecasts?org=${encodeURIComponent(org)}&timezone=${encodeURIComponent(timeZone)}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not load team projections.");
    if (state.teamForecasts !== request) return null;
    state.teamForecasts = { key, data, loading: false, error: null };
    if (!page.hidden && page.dataset.directoryMode === "members" && !state.selectedMemberLogin) renderMembers();
    return data;
  } catch (error) {
    if (state.teamForecasts !== request) return null;
    state.teamForecasts = { key, data: null, loading: false, error: error.message };
    if (!page.hidden && page.dataset.directoryMode === "members" && !state.selectedMemberLogin) renderMembers();
    console.warn(error.message);
    return null;
  }
}

function changeCalendarPeriod(offset) {
  const [year, month] = state.backlogCalendar.month.split("-").map(Number);
  const step = state.backlogCalendar.view === "yearly" ? 12 : state.backlogCalendar.view === "quarterly" ? 3 : 1;
  const next = new Date(Date.UTC(year, month - 1 + offset * step, 1));
  loadBacklogCalendar({ month: `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}` });
}

function renderPeople() {
  const people = visiblePeople();
  byId("peopleRankingLabel").innerHTML = `<span></span>${state.backlogSort === "bot" ? "Ranked by Qodo / CodeRabbit activity" : state.backlogSort === "oldest" ? "Ranked by oldest stale item" : "Ranked by neglect"}`;
  byId("peopleList").innerHTML = people.map((person) => {
    const sharedQueue = person.id === "unassigned" || person.id === "unowned-pr" || person.id.startsWith("team-");
    const summary = (person.summary?.source === "deterministic" && person.summary.en)
      || `${person.name} has ${person.items.length} tracked actions totaling ${person.neglectScore} neglect points. NEW items are visible but remain at zero points through day 6.`;
    return `<article class="person-card ${person.id === "unassigned" ? "unassigned" : ""} ${sharedQueue ? "shared" : ""}">
      <div class="person-brief">
        <div class="person-head">
          ${avatar(person)}
          <div class="person-name"><strong>${escapeHtml(person.name)}</strong><span>${sharedQueue ? "shared accountability queue" : `@${escapeHtml(person.login)}`}</span></div>
          <div class="person-score"><strong>${person.neglectScore}</strong><span>neglect pts</span></div>
        </div>
        <div class="person-summary">
          <span class="summary-label">Backlog summary</span>
          <p lang="en">${escapeHtml(summary)}</p>
        </div>
      </div>
      ${bucket(person, "issue")}
      ${bucket(person, "pull_request")}
      ${bucket(person, "review")}
    </article>`;
  }).join("");

  byId("peopleList").hidden = people.length === 0;
  byId("emptyState").hidden = people.length !== 0;
  byId("emptyStateTitle").textContent = state.data.source === "loading"
    ? "Loading the latest collected report…"
    : state.data.source === "empty"
      ? "No collected report yet. Add an organization to begin."
      : "No matching neglect. How refreshing.";
}

function render() {
  renderPolicy();
  renderBacklogCalendar();
  renderTestHealth();
  renderContainerSecurity();
  renderMembers();
  renderRepositories();
  renderSchedule();
  renderLoading();
  renderPeople();
  if (state.search) renderSearchResults();
  const summary = state.data.summary;
  byId("neglectScore").textContent = summary.neglectScore;
  byId("ghostCount").textContent = summary.ghosts;
  byId("nukeCount").textContent = summary.nuke;
  byId("itimCount").textContent = summary.zeroTolerance;
  byId("ghostHint").textContent = `${summary.ghostActions ?? summary.ghosts} accountable actions across these items.`;
  byId("nukeHint").textContent = `${summary.nukeActions ?? summary.nuke} accountable actions at 90d+.`;
  const trend = state.data.trend;
  if (state.data.source === "loading") {
    byId("scoreDelta").textContent = "—";
    byId("scoreDeltaLabel").textContent = "loading collected data";
  } else if (trend?.status === "compared") {
    const direction = trend.scoreDelta > 0 ? "+" : "";
    byId("scoreDelta").textContent = `${direction}${trend.scoreDelta}`;
    byId("scoreDeltaLabel").textContent = `points · ${trend.newWorkItems} new · ${trend.resolvedWorkItems} resolved`;
  } else {
    byId("scoreDelta").textContent = "Baseline";
    byId("scoreDeltaLabel").textContent = "waiting for the next snapshot";
  }
  renderOrganizationIdentity(state.data.org);
  const loading = state.data.source === "loading";
  const connected = state.data.source === "snapshot" || state.data.source === "live";
  byId("generatedLabel").textContent = loading ? "Loading report…" : state.data.generatedAt ? `Updated ${relativeTime(state.data.generatedAt)}` : "Not collected yet";
  byId("sourceLabel").textContent = loading ? "Loading data" : state.cacheHydrated ? "Cached snapshot" : connected ? "Collected snapshot" : "No report yet";
  byId("sourceHint").textContent = loading
    ? "Reading the latest snapshot"
    : state.cacheHydrated
      ? `${state.data.org} · refreshing in background`
      : connected ? `${state.data.org} · ${relativeTime(state.data.generatedAt)}` : "Add a GitHub organization";
  one(".status-dot").classList.toggle("live", connected);

  const audit = state.data.audit;
  byId("auditStrip").hidden = !audit;
  if (audit) {
    const needsReview = audit.warnings?.length > 0;
    byId("auditStrip").classList.toggle("review", needsReview);
    byId("auditIcon").textContent = needsReview ? "!" : "✓";
    byId("auditTitle").textContent = needsReview ? "Core data audit · manual review recommended" : "Core data audit passed";
    byId("auditDetail").textContent = `${audit.ghostItems} GHOST items validated · ${audit.duplicateActionWorkItems} multi-action items · ${audit.invalidGhosts} invalid GHOST · ${audit.botQueues} bot queues`;
    byId("auditNote").textContent = needsReview ? audit.warnings[0] : "No classification errors detected.";
  }
}

function renderOrganizationIdentity(org) {
  byId("orgName").textContent = org;
  byId("orgInitial").textContent = org[0]?.toUpperCase() || "G";
  updateOrganizationAvatar(byId("orgAvatar"), org);
}

function updateOrganizationAvatar(avatar, org) {
  const src = org !== "GitHub" && /^[A-Za-z0-9-]{1,39}$/.test(org)
    ? `https://github.com/${encodeURIComponent(org)}.png?size=80`
    : "";
  if ((avatar.getAttribute("src") || "") === src) return;
  avatar.hidden = true;
  avatar.onload = () => { avatar.hidden = !avatar.naturalWidth; };
  avatar.onerror = () => { avatar.hidden = true; };
  if (src) avatar.src = src;
  else avatar.removeAttribute("src");
}

function renderLoading() {
  const panel = byId("loadingPanel");
  panel.hidden = !state.loading.active;
  byId("loadingTitle").textContent = state.loading.title;
  byId("loadingDetail").textContent = state.loading.detail;
  document.body.classList.toggle("is-loading", state.loading.active);
  one("main").setAttribute("aria-busy", String(state.loading.active));
}

function setLoading(active, title = state.loading.title, detail = state.loading.detail) {
  state.loading = { active, title, detail };
  renderLoading();
}

function renderSchedule() {
  const day = scheduleDayLabels[state.schedule.day] || "Monday";
  byId("scheduleArmed").checked = Boolean(state.schedule.deliveryArmed);
  byId("priorityRemindersEnabled").checked = Boolean(state.schedule.priorityRemindersEnabled);
  const deliveryStatus = byId("chatDeliveryStatus");
  const weekly = Boolean(state.schedule.deliveryArmed);
  const reminders = Boolean(state.schedule.priorityRemindersEnabled);
  deliveryStatus.classList.toggle("armed", weekly || reminders);
  deliveryStatus.querySelector("strong").textContent = weekly && reminders
    ? "Weekly delivery and priority reminders are armed"
    : weekly ? "Scheduled Space delivery is armed"
      : reminders ? "Priority reminders are armed" : "Delivery is not armed";
  deliveryStatus.querySelector("span").textContent = weekly && reminders
    ? `${day} at ${state.schedule.time} · workdays 08:00–17:30 · WARN up to twice weekly · CRIT every 2h · NUKE every 1h.`
    : weekly ? `Next eligible ${day} at ${state.schedule.time} · one delivery claim per weekly cycle.`
      : reminders ? "Workday reminders 08:00–17:30 · WARN up to twice weekly · CRIT every 2h · NUKE every 1h."
        : "Configure Google Chat or Gmail, then enable the delivery modes you need.";
}

function updateScheduleEditor(day, time, timezone = state.schedule.timezone) {
  byId("settingsPage").dataset.day = day;
  all("[data-schedule-day]").forEach((button) => {
    const selected = button.dataset.scheduleDay === day;
    button.classList.toggle("active", selected);
    button.setAttribute("aria-checked", String(selected));
  });
  byId("scheduleCadence").textContent = `Every ${scheduleDayLabels[day]}`;
  byId("scheduleDetailTime").textContent = `${time} · ${timezone}`;
  byId("scheduleTimezoneHint").textContent = `Report timestamps will use ${timezone}.`;
}

function syncScheduleEditor() {
  byId("scheduleTime").value = state.schedule.time;
  populateTimezoneOptions(state.schedule.timezone);
  byId("scheduleArmed").checked = Boolean(state.schedule.deliveryArmed);
  byId("priorityRemindersEnabled").checked = Boolean(state.schedule.priorityRemindersEnabled);
  updateScheduleEditor(state.schedule.day, state.schedule.time, state.schedule.timezone);
}

function openSettingsPage({ updateHistory = true } = {}) {
  showDashboard();
  if (!byId("repositoryHealthSection").hidden) closeRepositoryHealthPage({ updateHistory: false });
  if (!byId("organizationPage").hidden) closeOrganizationPage({ updateHistory: false });
  syncScheduleEditor();
  byId("chatWebhookInput").value = "";
  byId("gmailAppPasswordInput").value = "";
  byId("scheduleError").textContent = "";
  byId("chatWebhookError").textContent = "";
  byId("chatRecipientsError").textContent = "";
  byId("gmailError").textContent = "";
  setActiveNav("navSettings");
  byId("settingsPage").hidden = false;
  document.body.classList.add("settings-page-open");
  one(".sidebar").classList.remove("open");
  if (updateHistory) updatePageUrl("settings", true);
  byId("deliverySettingsHeading").focus?.({ preventScroll: true });
  byId("settingsPage").scrollTo({ top: 0 });
  loadAdminSession().then(async (session) => {
    if (!session?.authenticated && session?.deliverySettingsAdminRequired !== false) {
      renderGoogleChatConfig({ webhook: { configured: false }, recipients: [], deliveries: [], adminRequired: true });
      renderGmailConfig({ configured: false, adminRequired: true });
      return;
    }
    await Promise.all([loadGoogleChatConfig(), loadGmailConfig()]);
    applyDeliveryAdminAccess();
  });
}

function closeSettingsPage({ updateHistory = true } = {}) {
  byId("chatWebhookInput").value = "";
  byId("gmailAppPasswordInput").value = "";
  byId("settingsPage").hidden = true;
  document.body.classList.remove("settings-page-open");
  if (updateHistory) updatePageUrl("settings", false, "replace");
  updateActiveNavFromScroll();
}

function openRepositoryHealthPage({ updateHistory = true } = {}) {
  showDashboard();
  if (!byId("settingsPage").hidden) closeSettingsPage({ updateHistory: false });
  if (!byId("organizationPage").hidden) closeOrganizationPage({ updateHistory: false });
  setActiveNav("navHealth");
  byId("repositoryHealthSection").hidden = false;
  document.body.classList.add("workspace-page-open");
  one(".sidebar").classList.remove("open");
  if (updateHistory) updatePageUrl("repository-health", true);
  byId("repositoryHealthSection").scrollTo({ top: 0 });
  loadContainerFindingDetails();
}

function closeRepositoryHealthPage({ updateHistory = true } = {}) {
  byId("repositoryHealthSection").hidden = true;
  document.body.classList.remove("workspace-page-open");
  if (updateHistory) updatePageUrl("repository-health", false, "replace");
  updateActiveNavFromScroll();
}

function openOrganizationPage({ updateHistory = true } = {}) {
  showDashboard();
  if (!byId("settingsPage").hidden) closeSettingsPage({ updateHistory: false });
  if (!byId("repositoryHealthSection").hidden) closeRepositoryHealthPage({ updateHistory: false });
  byId("organizationPage").dataset.directoryMode = "organization";
  byId("organizationPageKicker").textContent = "Organization";
  byId("organizationHeading").textContent = "Repository inventory";
  byId("organizationPageDescription").textContent = "Repository ownership, backlog totals, test health, and image risk in one organization view.";
  byId("organizationDirectory").hidden = false;
  byId("personDashboard").hidden = true;
  byId("membersSection").hidden = true;
  byId("repositoriesSection").hidden = false;
  byId("organizationPage").setAttribute("aria-labelledby", "organizationHeading");
  setActiveNav("navOrganization");
  byId("organizationPage").hidden = false;
  document.body.classList.add("workspace-page-open");
  one(".sidebar").classList.remove("open");
  if (updateHistory) updatePageUrl("organization", true);
  byId("organizationPage").scrollTo({ top: 0 });
}

function openMembersPage({ updateHistory = true } = {}) {
  showDashboard();
  if (!byId("settingsPage").hidden) closeSettingsPage({ updateHistory: false });
  if (!byId("repositoryHealthSection").hidden) closeRepositoryHealthPage({ updateHistory: false });
  byId("organizationPage").dataset.directoryMode = "members";
  byId("organizationPageKicker").textContent = "Members";
  byId("organizationHeading").textContent = "Teams and active members";
  byId("organizationPageDescription").textContent = "Team membership, primary and secondary associations, neglect scores, and projected trends.";
  byId("membersSection").hidden = false;
  byId("repositoriesSection").hidden = true;
  setActiveNav("navMembers");
  byId("organizationPage").hidden = false;
  document.body.classList.add("workspace-page-open");
  one(".sidebar").classList.remove("open");
  renderMemberDetail();
  if (updateHistory) updatePageUrl("members", true);
  byId("organizationPage").scrollTo({ top: 0 });
  loadTeamForecasts();
}

function closeOrganizationPage({ updateHistory = true } = {}) {
  byId("organizationPage").hidden = true;
  document.body.classList.remove("workspace-page-open");
  if (updateHistory) updatePageUrl("organization", false, "replace");
  updateActiveNavFromScroll();
}

function closeDedicatedPages() {
  if (!byId("settingsPage").hidden) closeSettingsPage({ updateHistory: false });
  if (!byId("repositoryHealthSection").hidden) closeRepositoryHealthPage({ updateHistory: false });
  if (!byId("organizationPage").hidden) closeOrganizationPage({ updateHistory: false });
}

function setHomeVisible(visible) {
  byId("appShell").classList.toggle("home-layout", visible);
  byId("homePage").hidden = !visible;
  byId("backlogContent").hidden = visible;
  byId("dashboardSidebar").hidden = visible;
  byId("dashboardTopbar").hidden = visible;
}

function openHomePage({ updateHistory = true } = {}) {
  closeDedicatedPages();
  setHomeVisible(true);
  closeSearch();
  setActiveNav("navHome");
  one(".sidebar").classList.remove("open");
  if (updateHistory) {
    updatePageUrl("home", false);
    window.scrollTo(0, 0);
    byId("homeHeading").focus({ preventScroll: true });
  }
  loadOrganizations();
}

function showDashboard() {
  closeOrganizationSetup();
  setHomeVisible(false);
  startDashboardReports();
}

function openBacklogPage({ updateHistory = true } = {}) {
  closeDedicatedPages();
  showDashboard();
  setActiveNav("navNeglect");
  one(".sidebar").classList.remove("open");
  if (updateHistory) {
    updatePageUrl("backlog", true);
    window.scrollTo(0, 0);
  }
}

function syncDedicatedPageFromLocation() {
  const page = dedicatedPageFromLocation();
  if (page === "settings") return openSettingsPage({ updateHistory: false });
  if (page === "repository-health") return openRepositoryHealthPage({ updateHistory: false });
  if (page === "members") return openMembersPage({ updateHistory: false });
  if (page === "organization") return openOrganizationPage({ updateHistory: false });
  if (page === "backlog") return openBacklogPage({ updateHistory: false });
  return openHomePage({ updateHistory: false });
}

function setActiveNav(id) {
  if (activeNavId === id) return;
  activeNavId = id;
  all(".nav-item").forEach((button) => {
    const active = button.id === id;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
}

function updateActiveNavFromScroll() {
  if (!byId("homePage").hidden) return;
  const marker = Math.min(180, window.innerHeight * .28);
  let active = navigationSections[0]?.dataset.navSection || "navNeglect";
  for (const section of navigationSections) {
    if (section.getBoundingClientRect().top <= marker) active = section.dataset.navSection;
  }
  setActiveNav(active);
}

async function loadSchedule() {
  try {
    const query = state.org ? `?org=${encodeURIComponent(state.org)}` : "";
    const response = await fetch(`/api/schedule${query}`);
    const schedule = await response.json();
    if (!response.ok) throw new Error(schedule.error || "Could not load the delivery schedule.");
    const timezoneChanged = state.schedule.timezone !== schedule.timezone;
    state.schedule = schedule;
    renderSchedule();
    if (!byId("settingsPage").hidden) syncScheduleEditor();
    if (timezoneChanged) {
      loadBacklogCalendar({ timeZone: schedule.timezone });
      loadTeamForecasts({ timeZone: schedule.timezone });
      if (state.selectedMemberLogin) loadPersonHistory({ month: monthInTimeZone(schedule.timezone), timeZone: schedule.timezone });
    }
  } catch (error) {
    console.warn(error.message);
  }
}

async function saveSchedule() {
  const button = byId("saveScheduleButton");
  const day = byId("settingsPage").dataset.day;
  const time = byId("scheduleTime").value;
  const timezone = byId("scheduleTimezone").value;
  const deliveryArmed = byId("scheduleArmed").checked;
  const priorityRemindersEnabled = byId("priorityRemindersEnabled").checked;
  button.disabled = true;
  button.textContent = "Saving…";
  byId("scheduleError").textContent = "";
  try {
    const query = state.org ? `?org=${encodeURIComponent(state.org)}` : "";
    const response = await fetch(`/api/schedule${query}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        day,
        time,
        timezone,
        deliveryArmed,
        priorityRemindersEnabled
      })
    });
    const schedule = await response.json();
    if (!response.ok) throw new Error(schedule.error || "Could not save the delivery schedule.");
    const timezoneChanged = state.schedule.timezone !== schedule.timezone;
    state.schedule = schedule;
    renderSchedule();
    syncScheduleEditor();
    if (timezoneChanged) {
      loadBacklogCalendar({ timeZone: schedule.timezone });
      loadTeamForecasts({ timeZone: schedule.timezone });
      if (state.selectedMemberLogin) loadPersonHistory({ month: monthInTimeZone(schedule.timezone), timeZone: schedule.timezone });
    }
    toast(`Schedule saved · ${scheduleDayLabels[schedule.day]} at ${schedule.time} · ${schedule.timezone}`);
  } catch (error) {
    byId("scheduleError").textContent = error.message;
  } finally {
    button.disabled = false;
    button.textContent = "Save schedule";
  }
}

function renderGoogleChatConfig(config) {
  state.googleChat = {
    webhook: config.webhook || { configured: false, updatedAt: null },
    recipients: config.recipients || [],
    deliveries: config.deliveries || []
  };
  const status = byId("chatWebhookStatus");
  byId("chatMethodLabel").textContent = state.googleChat.webhook.configured ? "GOOGLE CHAT · WEBHOOK CONNECTED" : "GOOGLE CHAT · PENDING WEBHOOK";
  status.className = `github-auth-status ${config.adminRequired ? "invalid" : state.googleChat.webhook.configured ? "connected" : "disconnected"}`;
  status.querySelector("b").textContent = config.adminRequired ? "Administrator required" : state.googleChat.webhook.configured ? "Webhook saved" : "Not connected";
  status.querySelector("small").textContent = config.adminRequired
    ? "Sign in from Data settings"
    : state.googleChat.webhook.configured
      ? `Stored privately · ${relativeTime(state.googleChat.webhook.updatedAt)}`
      : "Add the incoming webhook from your team Space";
  byId("disconnectChatButton").hidden = !state.googleChat.webhook.configured;
  renderChatRecipients();
  const latest = state.googleChat.deliveries[0];
  byId("chatDeliveryHistory").textContent = latest
    ? `Latest: ${latest.status} · ${latest.delivered}/${latest.attempted} delivered · ${relativeTime(latest.startedAt)}${latest.error ? ` · ${latest.error}` : ""}`
    : "No delivery attempts recorded.";
  applyDeliveryAdminAccess();
  applyTestHealthAuditAccess();
}

function renderChatRecipients() {
  const saved = new Map(state.googleChat.recipients.map((recipient) => [recipient.githubLogin.toLowerCase(), recipient]));
  const teamCatalog = [...new Map([
    ...(state.data.membership?.teams?.catalog || []),
    ...(state.data.members || []).flatMap((member) => member.teams || [])
  ].filter((team) => team?.slug).map((team) => [team.slug, team])).values()]
    .sort((left, right) => String(left.name || left.slug).localeCompare(String(right.name || right.slug)));
  const people = new Map();
  for (const member of state.data.members || []) {
    if (member.activity?.status === "inactive") continue;
    people.set(member.login.toLowerCase(), { login: member.login, name: member.name || member.login, member });
  }
  for (const person of state.data.people || []) {
    if (["unassigned", "unowned-pr"].includes(person.id) || person.id?.startsWith("team-")) continue;
    const login = person.login || person.id;
    if (login) people.set(login.toLowerCase(), { ...people.get(login.toLowerCase()), login, name: person.name || login });
  }
  for (const recipient of state.googleChat.recipients) {
    if (!people.has(recipient.githubLogin.toLowerCase())) people.set(recipient.githubLogin.toLowerCase(), { login: recipient.githubLogin, name: recipient.githubLogin });
  }
  const entries = [...people.values()].sort((a, b) => a.login.localeCompare(b.login));
  byId("chatRecipientList").innerHTML = entries.length ? entries.map((person) => {
    const recipient = saved.get(person.login.toLowerCase());
    const classification = memberTeamClassification(person.member);
    const automaticTeam = classification.memberships?.[0] || null;
    const automaticLabel = automaticTeam?.name || automaticTeam?.slug || "Outsource";
    const teamOptions = teamCatalog.map((team) => `<option value="${escapeHtml(team.slug)}" ${recipient?.primaryTeamSlug === team.slug ? "selected" : ""}>${escapeHtml(team.name || team.slug)}</option>`).join("");
    const membershipLabel = classification.memberships?.length
      ? classification.memberships.map((team) => team.name || team.slug).join(", ")
      : "No visible GitHub team";
    const searchText = `${person.login} @${person.login} ${person.name} ${membershipLabel}`.toLocaleLowerCase();
    return `<label class="chat-recipient-row" data-recipient-search-row data-recipient-search="${escapeHtml(searchText)}">
      <input type="checkbox" data-chat-enabled="${escapeHtml(person.login)}" ${recipient?.enabled !== false ? "checked" : ""}>
      <span><strong>@${escapeHtml(person.login)}</strong><small title="${escapeHtml(membershipLabel)}">${escapeHtml(membershipLabel)}</small></span>
      <select data-primary-team="${escapeHtml(person.login)}" aria-label="Primary team for ${escapeHtml(person.login)}" title="All visible teams: ${escapeHtml(membershipLabel)}">
        <option value="" ${recipient?.primaryTeamSlug ? "" : "selected"}>Auto · ${escapeHtml(automaticLabel)}</option>
        ${teamOptions}
      </select>
      <select data-member-role="${escapeHtml(person.login)}" aria-label="Role for ${escapeHtml(person.login)}">
        <option value="developer" ${(recipient?.memberRole || "developer") === "developer" ? "selected" : ""}>Developer</option>
        <option value="manager" ${recipient?.memberRole === "manager" ? "selected" : ""}>Manager</option>
      </select>
      <input inputmode="numeric" autocomplete="off" data-chat-user-id="${escapeHtml(person.login)}" value="${escapeHtml(recipient?.chatUserId || "")}" placeholder="Google Chat user ID" aria-label="Google Chat user ID for ${escapeHtml(person.login)}">
      <input type="email" autocomplete="off" autocapitalize="none" spellcheck="false" data-work-email="${escapeHtml(person.login)}" value="${escapeHtml(recipient?.workEmail || "")}" placeholder="Work email" aria-label="Work email for ${escapeHtml(person.login)}">
    </label>`;
  }).join("") + `<span class="chat-recipient-empty" data-recipient-search-empty hidden>No members match this search.</span>` : `<span class="chat-recipient-empty">No active organization members are available in the current snapshot.</span>`;
  const mappedCount = state.googleChat.recipients.filter((recipient) => recipient.enabled && (recipient.chatUserId || recipient.workEmail)).length;
  const managerCount = state.googleChat.recipients.filter((recipient) => recipient.memberRole === "manager").length;
  const teamOverrideCount = state.googleChat.recipients.filter((recipient) => recipient.primaryTeamSlug).length;
  byId("chatRecipientCount").textContent = `${managerCount} manager${managerCount === 1 ? "" : "s"} · ${teamOverrideCount} team override${teamOverrideCount === 1 ? "" : "s"} · ${mappedCount} delivery mapping${mappedCount === 1 ? "" : "s"}`;
  filterChatRecipients();
  applyDeliveryAdminAccess();
}

function filterChatRecipients() {
  const query = byId("chatRecipientSearch").value.trim().toLocaleLowerCase();
  const list = byId("chatRecipientList");
  const rows = [...list.querySelectorAll("[data-recipient-search-row]")];
  let visible = 0;
  for (const row of rows) {
    const matches = !query || row.dataset.recipientSearch.includes(query);
    row.hidden = !matches;
    if (matches) visible += 1;
  }
  const empty = list.querySelector("[data-recipient-search-empty]");
  if (empty) empty.hidden = !query || visible > 0;
}

async function loadGoogleChatConfig() {
  const status = byId("chatWebhookStatus");
  status.className = "github-auth-status checking";
  status.querySelector("b").textContent = "Checking…";
  try {
    const response = await fetch(`/api/google-chat?org=${encodeURIComponent(state.org)}`);
    const config = await response.json();
    if (!response.ok) throw new Error(config.error || "Could not load Google Chat delivery settings.");
    renderGoogleChatConfig(config);
  } catch (error) {
    byId("chatWebhookError").textContent = error.message;
  }
}

async function saveGoogleChatWebhook() {
  const webhookUrl = byId("chatWebhookInput").value.trim();
  if (!webhookUrl) return void (byId("chatWebhookError").textContent = "Paste the incoming webhook URL from your Google Chat Space.");
  const button = byId("saveChatWebhookButton");
  button.disabled = true;
  button.textContent = "Saving…";
  byId("chatWebhookError").textContent = "";
  try {
    const response = await fetch(`/api/google-chat?org=${encodeURIComponent(state.org)}`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ webhookUrl })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Could not save the Google Chat webhook.");
    byId("chatWebhookInput").value = "";
    state.googleChat.webhook = result.webhook;
    renderGoogleChatConfig(state.googleChat);
    toast("Google Chat webhook saved. No message was sent.");
  } catch (error) {
    byId("chatWebhookError").textContent = error.message;
  } finally {
    button.disabled = false;
    button.textContent = "Save webhook";
  }
}

async function disconnectGoogleChat() {
  if (!window.confirm("Remove the Google Chat webhook? Gmail will remain connected if configured.")) return;
  byId("chatWebhookError").textContent = "";
  try {
    const response = await fetch(`/api/google-chat?org=${encodeURIComponent(state.org)}`, { method: "DELETE" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Could not remove the Google Chat webhook.");
    await Promise.all([loadGoogleChatConfig(), loadSchedule()]);
    toast(state.gmail.configured
      ? "Google Chat disconnected. Other notification channels remain active."
      : "Google Chat disconnected. The schedule was disarmed because no channel remains.");
  } catch (error) {
    byId("chatWebhookError").textContent = error.message;
  }
}

async function sendGoogleChatTest() {
  const button = byId("testChatButton");
  button.disabled = true;
  button.textContent = "Sending…";
  byId("chatWebhookError").textContent = "";
  try {
    const response = await fetch("/api/google-chat/test", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ org: state.org, deliveryArmed: state.schedule.deliveryArmed })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Google Chat test failed.");
    byId("chatTestResult").textContent = `Google Chat test delivered · message ${result.messageName || "ID unavailable"}`;
    toast("Test message delivered to the Google Chat Space.");
  } catch (error) {
    byId("chatWebhookError").textContent = error.message;
  } finally {
    button.disabled = deliverySettingsLocked();
    button.textContent = "Send test";
  }
}

async function sendGoogleChatOverall() {
  const button = byId("sendChatOverallButton");
  button.disabled = true;
  button.textContent = "Sending report…";
  byId("chatWebhookError").textContent = "";
  try {
    const response = await fetch("/api/google-chat/overall", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ org: state.org })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Google Chat overall report failed.");
    if (result.leaderboardDelivered === false) {
      byId("chatTestResult").textContent = `Overall delivered · leaderboard failed · snapshot ${relativeTime(result.snapshotGeneratedAt)}`;
      byId("chatWebhookError").textContent = result.error || "The overall report arrived, but its leaderboard reply did not.";
      toast(`Overall ${result.org} report delivered; leaderboard failed.`);
    } else {
      byId("chatTestResult").textContent = `Overall + top-three leaderboard delivered · snapshot ${relativeTime(result.snapshotGeneratedAt)}`;
      toast(`Overall ${result.org} report and leaderboard delivered.`);
    }
  } catch (error) {
    byId("chatWebhookError").textContent = error.message;
  } finally {
    button.disabled = deliverySettingsLocked();
    button.textContent = "Send overall report";
  }
}

async function saveGoogleChatRecipients() {
  const recipients = all("[data-member-role]").map((roleInput) => {
    const githubLogin = roleInput.dataset.memberRole;
    const chatUserIdInput = byId("chatRecipientList").querySelector(`[data-chat-user-id="${CSS.escape(githubLogin)}"]`);
    const workEmailInput = byId("chatRecipientList").querySelector(`[data-work-email="${CSS.escape(githubLogin)}"]`);
    return {
      githubLogin,
      memberRole: roleInput.value,
      primaryTeamSlug: byId("chatRecipientList").querySelector(`[data-primary-team="${CSS.escape(githubLogin)}"]`)?.value || "",
      chatUserId: chatUserIdInput?.value.trim() || "",
      workEmail: workEmailInput?.value.trim() || "",
      enabled: byId("chatRecipientList").querySelector(`[data-chat-enabled="${CSS.escape(githubLogin)}"]`)?.checked !== false
    };
  });
  const button = byId("saveChatRecipientsButton");
  button.disabled = true;
  button.textContent = "Saving…";
  byId("chatRecipientsError").textContent = "";
  try {
    const response = await fetch("/api/google-chat/recipients", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ org: state.org, recipients })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Could not save delivery identity mappings.");
    state.googleChat.recipients = result.recipients;
    renderChatRecipients();
    await loadLatestSnapshot({ silent: true, org: state.org });
    toast(`Saved roles and delivery identities for ${result.recipients.length} member${result.recipients.length === 1 ? "" : "s"}.`);
  } catch (error) {
    byId("chatRecipientsError").textContent = error.message;
  } finally {
    button.disabled = false;
    button.textContent = "Save roles & identities";
  }
}

function renderGmailConfig(config) {
  state.gmail = { ...state.gmail, ...config };
  const status = byId("gmailStatus");
  byId("gmailMethodLabel").textContent = config.configured ? "GMAIL · ACCOUNT CONNECTED" : "GMAIL · PENDING ACCOUNT";
  status.className = `github-auth-status ${config.adminRequired ? "invalid" : config.configured ? "connected" : "disconnected"}`;
  status.querySelector("b").textContent = config.adminRequired ? "Administrator required" : config.configured ? "Gmail account verified" : "Not configured";
  status.querySelector("small").textContent = config.adminRequired
    ? "Sign in from Data settings"
    : config.configured
      ? `${config.senderEmail} → ${config.recipientEmail}`
      : "Add a Google account, App Password, and recipient";
  byId("disconnectGmailButton").hidden = !config.configured;
  if (config.senderEmail) byId("gmailSenderInput").value = config.senderEmail;
  if (config.recipientEmail) byId("gmailRecipientInput").value = config.recipientEmail;
  applyDeliveryAdminAccess();
}

async function loadGmailConfig() {
  const status = byId("gmailStatus");
  status.className = "github-auth-status checking";
  status.querySelector("b").textContent = "Checking…";
  try {
    const response = await fetch(`/api/gmail?org=${encodeURIComponent(state.org)}`);
    const config = await response.json();
    if (!response.ok) throw new Error(config.error || "Could not load Gmail delivery settings.");
    renderGmailConfig(config);
  } catch (error) {
    byId("gmailError").textContent = error.message;
  }
}

async function saveGmailConfig() {
  const senderEmail = byId("gmailSenderInput").value.trim();
  const appPassword = byId("gmailAppPasswordInput").value.trim();
  const recipientEmail = byId("gmailRecipientInput").value.trim();
  if (!senderEmail || !recipientEmail || (!state.gmail.configured && !appPassword)) {
    return void (byId("gmailError").textContent = state.gmail.configured
      ? "Enter the Google account and sample recipient. Leave App Password blank to keep the connected credential."
      : "Enter the Google account, 16-character App Password, and sample recipient.");
  }
  if (state.gmail.configured && senderEmail.toLowerCase() !== state.gmail.senderEmail?.toLowerCase() && !appPassword) {
    return void (byId("gmailError").textContent = "Enter the Google App Password when changing the sender account.");
  }
  const button = byId("saveGmailButton");
  button.disabled = true;
  button.textContent = appPassword ? "Verifying…" : "Saving…";
  byId("gmailError").textContent = "";
  try {
    const response = await fetch(`/api/gmail?org=${encodeURIComponent(state.org)}`, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ senderEmail, ...(appPassword ? { appPassword } : {}), recipientEmail })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Gmail could not verify this account and App Password.");
    byId("gmailAppPasswordInput").value = "";
    renderGmailConfig(result);
    toast(result.credentialsVerified
      ? `Gmail verified as ${result.senderEmail}. No email was sent.`
      : `Sample recipient updated to ${result.recipientEmail}. No email was sent.`);
  } catch (error) {
    byId("gmailError").textContent = error.message;
  } finally {
    button.disabled = deliverySettingsLocked();
    button.textContent = "Save changes";
  }
}

async function disconnectGmail() {
  if (!window.confirm("Remove the Gmail App Password from this dashboard? Other connected channels will remain active.")) return;
  byId("gmailError").textContent = "";
  try {
    const response = await fetch(`/api/gmail?org=${encodeURIComponent(state.org)}`, { method: "DELETE" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Could not remove the Gmail credential.");
    byId("gmailSenderInput").value = "";
    byId("gmailAppPasswordInput").value = "";
    byId("gmailRecipientInput").value = "";
    renderGmailConfig(result);
    await loadSchedule();
    toast(state.googleChat.webhook.configured
      ? "Gmail disconnected. Other notification channels remain active."
      : "Gmail disconnected. The schedule was disarmed because no channel remains.");
  } catch (error) {
    byId("gmailError").textContent = error.message;
  }
}

async function sendGmailPersonSample() {
  const button = byId("sendGmailSampleButton");
  button.disabled = true;
  button.textContent = "Sending sample…";
  byId("gmailError").textContent = "";
  try {
    const response = await fetch("/api/gmail/person-sample", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ org: state.org })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Gmail personal sample failed.");
    byId("gmailTestResult").textContent = `@${result.githubLogin} sample · ${result.actionCount} actions · delivered to ${result.recipientEmail} · snapshot ${relativeTime(result.snapshotGeneratedAt)}`;
    toast(`@${result.githubLogin} personal sample delivered to ${result.recipientEmail}.`);
  } catch (error) {
    byId("gmailError").textContent = error.message;
  } finally {
    button.disabled = deliverySettingsLocked();
    button.textContent = "Send personal sample";
  }
}

async function sendGmailManagerSample() {
  const button = byId("sendGmailManagerSampleButton");
  button.disabled = true;
  button.textContent = "Sending sample…";
  byId("gmailError").textContent = "";
  try {
    const response = await fetch("/api/gmail/manager-sample", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ org: state.org })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Gmail manager sample failed.");
    byId("gmailTestResult").textContent = `Manager sample · ${result.memberCount} ranked members · ${result.actionCount} actions · delivered to ${result.recipientEmail} · snapshot ${relativeTime(result.snapshotGeneratedAt)}`;
    toast(`Manager summary sample delivered to ${result.recipientEmail}.`);
  } catch (error) {
    byId("gmailError").textContent = error.message;
  } finally {
    button.disabled = deliverySettingsLocked();
    button.textContent = "Send manager sample";
  }
}

function syncOrganizationSetupButtons() {
  const open = !byId("organizationSetup").hidden;
  const selectedOrg = state.organizationSettingsOrg;
  byId("homeSetupButton").setAttribute("aria-expanded", String(open && !selectedOrg));
  all("[data-organization-actions]").forEach((menu) => {
    menu.hidden = !state.adminSession.authenticated;
    if (menu.hidden) menu.open = false;
  });
}

function closeOrganizationMenus(except = null) {
  all("[data-organization-actions][open]").forEach((menu) => {
    if (menu !== except) menu.open = false;
  });
}

function openOrganizationSetup({ org = null } = {}) {
  if (org && !state.adminSession.authenticated) return;
  if (byId("homePage").hidden) openHomePage();
  githubAuthRevision += 1;
  state.organizationSettingsOrg = org;
  byId("orgInput").value = org || "";
  byId("orgInput").readOnly = Boolean(org);
  byId("savedOrgHint").textContent = org ? "Changes apply only to this organization." : "Enter the GitHub organization login, not the full URL.";
  byId("organizationSetupHeading").textContent = org ? `Settings for ${org}` : "Connect a GitHub organization";
  byId("organizationSetupDescription").textContent = org
    ? "Replace or disconnect the GitHub token for this organization. Saved reports are kept."
    : "Create the administrator first, then connect each organization with its own GitHub token. Saved reports remain visible to dashboard visitors.";
  byId("githubTokenInput").value = "";
  byId("formError").textContent = "";
  byId("githubAuthError").textContent = "";
  renderGithubAuthStatus({ org, loading: Boolean(org) });
  byId("adminAuthError").textContent = "";
  byId("organizationSetup").hidden = false;
  byId("loadOrgButton").hidden = Boolean(org) || !state.adminSession.authenticated;
  syncOrganizationSetupButtons();
  byId("organizationSetupHeading").focus();
  loadAdminSession().then((session) => {
    if (session?.authenticated && !byId("organizationSetup").hidden) loadGithubAuthStatus();
  });
}

function closeOrganizationSetup() {
  githubAuthRevision += 1;
  byId("organizationSetup").hidden = true;
  state.organizationSettingsOrg = null;
  byId("orgInput").readOnly = false;
  syncOrganizationSetupButtons();
  for (const id of ["githubTokenInput", "adminLoginPassword", "adminSetupPassword", "adminSetupPasswordConfirm", "adminSetupProof"]) {
    byId(id).value = "";
  }
}

function renderAdminSession(session) {
  state.adminSession = session;
  const authenticated = Boolean(session.authenticated);
  byId("adminProtectedSettings").hidden = !authenticated;
  byId("loadOrgButton").hidden = !authenticated || Boolean(state.organizationSettingsOrg);
  byId("adminLogoutButton").hidden = !authenticated;
  byId("adminLoginFields").hidden = authenticated || !session.configured;
  byId("adminSetupFields").hidden = authenticated || session.configured !== false;
  byId("adminAccessHeading").textContent = authenticated
    ? `Signed in as ${session.username}`
    : session.configured === false
      ? "Create the first administrator"
      : session.configured
        ? "Administrator sign in"
        : "Checking administrator status…";
  byId("homeSetupButton").textContent = authenticated ? "Add organization"
    : session.configured === false ? "Set up administrator"
      : session.configured ? "Admin sign in" : "Set up organization";
  syncOrganizationSetupButtons();
  applyDeliveryAdminAccess();
  applyTestHealthAuditAccess();
  applyContainerScanAccess();
}

function deliverySettingsLocked() {
  return state.adminSession.deliverySettingsAdminRequired !== false && !state.adminSession.authenticated;
}

function applyDeliveryAdminAccess() {
  const deliveryLocked = deliverySettingsLocked();
  const scheduleLocked = !state.adminSession.authenticated;
  const deliveryControlIds = [
    "chatWebhookInput", "disconnectChatButton", "testChatButton", "sendChatOverallButton", "saveChatWebhookButton",
    "saveChatRecipientsButton", "gmailSenderInput",
    "gmailAppPasswordInput", "gmailRecipientInput", "disconnectGmailButton",
    "sendGmailSampleButton", "sendGmailManagerSampleButton", "saveGmailButton"
  ];
  for (const id of deliveryControlIds) {
    const control = byId(id);
    if (control) control.disabled = deliveryLocked;
  }
  all("[data-chat-enabled], [data-member-role], [data-chat-user-id], [data-work-email]").forEach((control) => { control.disabled = deliveryLocked; });
  all("[data-schedule-day]").forEach((control) => { control.disabled = scheduleLocked; });
  for (const id of ["scheduleTime", "scheduleTimezone", "scheduleArmed", "priorityRemindersEnabled", "saveScheduleButton"]) {
    const control = byId(id);
    if (control) control.disabled = scheduleLocked;
  }
  const lockMessage = "Administrator sign-in is required to change settings or send reports.";
  for (const id of ["chatWebhookInput", "gmailSenderInput",
    "gmailAppPasswordInput", "gmailRecipientInput", "saveChatRecipientsButton", "saveScheduleButton"]) {
    const control = byId(id);
    if (control) control.title = (id === "saveScheduleButton" ? scheduleLocked : deliveryLocked) ? lockMessage : "";
  }
}

async function loadAdminSession() {
  try {
    const response = await fetch("/api/admin/session");
    const session = await response.json();
    if (!response.ok) throw new Error(session.error || "Could not read administrator status.");
    renderAdminSession(session);
    return session;
  } catch (error) {
    byId("adminAuthError").textContent = error.message;
    renderAdminSession({ configured: null, authenticated: false, username: null, deliverySettingsAdminRequired: true });
    return null;
  }
}

async function loginAdministrator() {
  const button = byId("adminLoginButton");
  button.disabled = true;
  button.textContent = "Signing in…";
  byId("adminAuthError").textContent = "";
  try {
    const response = await fetch("/api/admin/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: byId("adminLoginUsername").value, password: byId("adminLoginPassword").value })
    });
    const session = await response.json();
    if (!response.ok) throw new Error(session.error || "Administrator sign-in failed.");
    byId("adminLoginPassword").value = "";
    renderAdminSession(session);
    await Promise.all([loadOrganizations(), loadGithubAuthStatus()]);
    toast(`Administrator signed in as ${session.username}`);
  } catch (error) {
    byId("adminAuthError").textContent = error.message;
  } finally {
    button.disabled = false;
    button.textContent = "Sign in";
  }
}

async function setupAdministrator() {
  const button = byId("adminSetupButton");
  button.disabled = true;
  button.textContent = "Creating…";
  byId("adminAuthError").textContent = "";
  try {
    const response = await fetch("/api/admin/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: byId("adminSetupUsername").value,
        password: byId("adminSetupPassword").value,
        confirmPassword: byId("adminSetupPasswordConfirm").value,
        setupKey: byId("adminSetupProof").value
      })
    });
    const session = await response.json();
    if (!response.ok) throw new Error(session.error || "Could not create the administrator.");
    for (const id of ["adminSetupPassword", "adminSetupPasswordConfirm", "adminSetupProof"]) byId(id).value = "";
    renderAdminSession(session);
    await Promise.all([loadOrganizations(), loadGithubAuthStatus()]);
    toast(`Administrator ${session.username} created`);
  } catch (error) {
    byId("adminAuthError").textContent = error.message;
  } finally {
    button.disabled = false;
    button.textContent = "Create administrator";
  }
}

async function logoutAdministrator() {
  byId("adminAuthError").textContent = "";
  try {
    const response = await fetch("/api/admin/session", { method: "DELETE" });
    const session = await response.json();
    if (!response.ok) throw new Error(session.error || "Could not sign out.");
    renderAdminSession(session);
    byId("githubTokenInput").value = "";
    toast("Administrator signed out.");
  } catch (error) {
    byId("adminAuthError").textContent = error.message;
  }
}

function renderGithubAuthStatus(status) {
  const element = byId("githubAuthStatus");
  const tone = status.loading ? "checking" : status.configured ? status.valid ? "connected" : "invalid" : "disconnected";
  element.className = `github-auth-status ${tone}`;
  const title = element.querySelector("b");
  const detail = element.querySelector("small");
  if (status.loading) {
    title.textContent = "Checking…";
    detail.textContent = `Checking the saved token for ${status.org}`;
  } else if (status.configured && status.valid) {
    title.textContent = status.account?.login ? `Connected as @${status.account.login}` : "Token connected";
    detail.textContent = `Saved for ${status.org}`;
  } else if (status.configured) {
    title.textContent = "Token needs attention";
    detail.textContent = status.error || "GitHub could not validate this credential";
  } else if (status.org) {
    title.textContent = "Not connected";
    detail.textContent = `Add a read-only token for ${status.org}`;
  } else {
    title.textContent = "Choose an organization";
    detail.textContent = "Each organization has its own token";
  }
  byId("disconnectGithubButton").hidden = !status.configured;
}

let githubAuthRevision = 0;
const githubAuthOrganization = () => state.organizationSettingsOrg || byId("orgInput").value.trim().toLowerCase();

async function loadGithubAuthStatus() {
  const org = githubAuthOrganization();
  const revision = ++githubAuthRevision;
  if (!state.adminSession.authenticated || !/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/.test(org)) {
    renderGithubAuthStatus({ configured: false });
    return null;
  }
  renderGithubAuthStatus({ org, loading: true });
  try {
    const response = await fetch(`/api/github-auth?org=${encodeURIComponent(org)}`);
    const status = await response.json();
    if (!response.ok) throw new Error(status.error || "Could not read GitHub authentication status.");
    if (revision === githubAuthRevision) renderGithubAuthStatus(status);
    return status;
  } catch (error) {
    if (revision === githubAuthRevision) {
      renderGithubAuthStatus({ org, configured: false });
      byId("githubAuthError").textContent = error.message;
    }
    return null;
  }
}

async function saveGithubAuth({ silent = false } = {}) {
  const button = byId("saveGithubTokenButton");
  const disconnectButton = byId("disconnectGithubButton");
  if (!state.adminSession.authenticated || button.disabled || disconnectButton.disabled) return;
  const token = byId("githubTokenInput").value.trim();
  const org = githubAuthOrganization();
  if (!org || !token) {
    const message = !org ? "Choose the GitHub organization first." : "Paste a GitHub personal access token first.";
    byId("githubAuthError").textContent = message;
    throw new Error(message);
  }
  const revision = ++githubAuthRevision;
  button.disabled = true;
  disconnectButton.disabled = true;
  button.textContent = "Verifying…";
  byId("githubAuthError").textContent = "";
  let status;
  try {
    const response = await fetch("/api/github-auth", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, org })
    });
    status = await response.json();
    if (!response.ok) throw new Error(status.error || "GitHub could not verify that token.");
    if (revision === githubAuthRevision) {
      byId("githubTokenInput").value = "";
      renderGithubAuthStatus(status);
    }
    await loadOrganizations();
  } catch (error) {
    if (revision === githubAuthRevision) byId("githubAuthError").textContent = error.message;
    throw error;
  } finally {
    button.disabled = false;
    disconnectButton.disabled = false;
    button.textContent = "Save & verify";
  }
  if (!silent) toast(`GitHub token saved for ${org}.`);
  return status;
}

async function disconnectGithubAuth() {
  const org = githubAuthOrganization();
  const button = byId("disconnectGithubButton");
  const saveButton = byId("saveGithubTokenButton");
  if (!state.adminSession.authenticated || button.disabled || saveButton.disabled) return;
  if (!org || !window.confirm(`Disconnect GitHub for ${org}? Its saved reports will remain, but new collection will stop until you add another token.`)) return;
  const revision = ++githubAuthRevision;
  button.disabled = true;
  saveButton.disabled = true;
  byId("githubAuthError").textContent = "";
  try {
    const response = await fetch(`/api/github-auth?org=${encodeURIComponent(org)}`, { method: "DELETE" });
    const status = await response.json();
    if (!response.ok) throw new Error(status.error || "Could not remove the GitHub token.");
    if (revision === githubAuthRevision) renderGithubAuthStatus(status);
    await loadOrganizations();
    toast(`GitHub token removed for ${org}.`);
  } catch (error) {
    if (revision === githubAuthRevision) byId("githubAuthError").textContent = error.message;
  } finally {
    button.disabled = false;
    saveButton.disabled = false;
  }
}

async function loadLive() {
  if (!state.adminSession.authenticated) return;
  if (state.organizationSettingsOrg) return;
  const org = byId("orgInput").value.trim();
  if (!org) return void (byId("formError").textContent = "Enter a GitHub organization.");
  const button = byId("loadOrgButton");
  if (button.disabled || byId("saveGithubTokenButton").disabled) return;
  button.disabled = true;
  button.textContent = "Collecting…";
  byId("formError").textContent = "";
  const status = byId("homeCollectionStatus");
  status.hidden = false;
  status.textContent = `Preparing to collect ${org}…`;
  try {
    if (byId("githubTokenInput").value.trim()) await saveGithubAuth({ silent: true });
    const result = await runBacklogRefresh(org, {
      loadReports: false,
      onProgress: (active, title, detail) => {
        if (active) status.textContent = `${title} · ${detail}`;
      }
    });
    if (result.deferred) {
      status.textContent = result.message;
      return;
    }
    await loadOrganizations();
    status.textContent = `${result.org} is ready. Open its backlog from Saved organizations.`;
    if (!state.organizationSettingsOrg && githubAuthOrganization() === org.toLowerCase()) {
      byId("orgInput").value = "";
      loadGithubAuthStatus();
    }
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
    button.textContent = "Add & collect";
  }
}

async function removeSavedOrganization(org, menu) {
  if (!state.adminSession.authenticated) return;
  const confirmed = window.confirm(`Remove ${org} from Backlog Atlas? Its saved token will be discarded and scheduled collection and notifications will stop. Existing reports and the GitHub organization are kept. You can reconnect it later.`);
  if (!confirmed) return;
  menu.open = false;
  const button = menu.querySelector('[data-organization-action="remove"]');
  button.disabled = true;
  try {
    const response = await fetch(`/api/organizations?org=${encodeURIComponent(org)}`, { method: "DELETE" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Could not remove the organization.");
    if (state.organizationSettingsOrg === org) closeOrganizationSetup();
    await loadOrganizations();
    byId("homeSetupButton").focus();
    toast(`${org} removed. Saved reports were kept.`);
  } catch (error) {
    menu.querySelector("summary").focus();
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

let organizationListRevision = 0;

async function loadOrganizations() {
  const revision = ++organizationListRevision;
  const list = byId("homeOrganizations");
  const message = byId("homeOrganizationsMessage");
  try {
    const response = await fetch("/api/organizations");
    const data = await response.json();
    if (revision !== organizationListRevision) return;
    if (!response.ok) throw new Error(data.error || "Could not load saved organizations.");
    const organizations = data.organizations;
    byId("organizationOptions").innerHTML = organizations
      .map((organization) => `<option value="${escapeHtml(organization)}"></option>`)
      .join("");
    byId("homeOrganizationCount").textContent = `${organizations.length} saved`;
    const organizationsKey = JSON.stringify(organizations);
    if (list.dataset.organizations !== organizationsKey) {
      list.innerHTML = organizations.map((org) => `<li><a href="/backlog?org=${encodeURIComponent(org)}">
        <span class="home-org-name">
          <span class="org-avatar" aria-hidden="true">
            <span>${escapeHtml(org[0]?.toUpperCase() || "G")}</span>
            <img data-org-login="${escapeHtml(org)}" alt="" width="32" height="32" referrerpolicy="no-referrer" hidden>
          </span>
          <strong>${escapeHtml(org)}</strong>
        </span>
        <span class="home-org-link-hint">Open backlog <span aria-hidden="true">→</span></span>
      </a><details class="home-org-actions" data-organization-actions="${escapeHtml(org)}" hidden>
        <summary aria-label="Actions for ${escapeHtml(org)}" title="Organization actions"><span aria-hidden="true">⋮</span></summary>
        <div class="home-org-action-menu">
          <button type="button" data-organization-action="credential">Change credential</button>
          <button type="button" data-organization-action="remove">Remove organization</button>
        </div>
      </details></li>`).join("");
      list.querySelectorAll("img[data-org-login]").forEach((avatar) => updateOrganizationAvatar(avatar, avatar.dataset.orgLogin));
      list.dataset.organizations = organizationsKey;
      syncOrganizationSetupButtons();
    }
    list.hidden = !organizations.length;
    message.hidden = Boolean(organizations.length);
    message.textContent = "No organizations saved yet. An administrator can add the first one.";
  } catch (error) {
    if (revision !== organizationListRevision) return;
    message.hidden = false;
    message.textContent = error.message;
  }
}

async function loadLatestSnapshot({ silent = false, org = state.org, fallbackToLatest = false } = {}) {
  try {
    const query = org ? `?org=${encodeURIComponent(org)}` : "";
    const validatingCurrentOrg = !org || String(state.data.org || "").toLowerCase() === String(org).toLowerCase();
    const headers = validatingCurrentOrg && state.reportEtags.snapshot
      ? { "If-None-Match": state.reportEtags.snapshot }
      : {};
    const response = await fetch(`/api/snapshot/latest${query}`, { headers });
    if (response.status === 304) {
      const needsPersonHistory = Boolean(state.selectedMemberLogin && !state.personHistory.data);
      if (needsPersonHistory) {
        state.personHistory = {
          ...state.personHistory,
          login: state.selectedMemberLogin,
          month: monthInTimeZone(state.schedule.timezone),
          timeZone: state.schedule.timezone,
          data: null,
          loading: true,
          error: null,
          selectedDate: null
        };
      }
      if (state.cacheHydrated) {
        state.cacheHydrated = false;
        render();
      }
      if (needsPersonHistory) await loadPersonHistory({ org: state.data.org });
      loadTeamForecasts({ org: state.data.org });
      return state.data;
    }
    if (response.status === 404 && fallbackToLatest && org) {
      return loadLatestSnapshot({ silent, org: "", fallbackToLatest: false });
    }
    if (response.status === 404) {
      if (state.data.source === "loading") {
        state.data = emptyData("empty");
        state.loading.active = false;
        render();
      }
      return;
    }
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not read the collected snapshot.");
    const initialLoad = state.data.source === "loading";
    const wasCacheHydrated = state.cacheHydrated;
    const changed = !sameReport(state.data, data);
    if (changed || initialLoad) state.data = data;
    state.org = data.org;
    state.cacheHydrated = false;
    state.reportEtags.snapshot = response.headers.get("etag");
    if (initialLoad) state.loading.active = false;
    localStorage.setItem("backlog-atlas-org", data.org);
    if (changed || initialLoad || wasCacheHydrated) render();
    if (changed || initialLoad || wasCacheHydrated) loadBacklogCalendar({ org: data.org });
    if (changed || initialLoad || wasCacheHydrated) loadTeamForecasts({ org: data.org });
    if ((changed || initialLoad || wasCacheHydrated) && state.selectedMemberLogin) loadPersonHistory({ org: data.org });
    persistReportCache();
    if (!silent) toast(`Loaded collected snapshot · ${data.summary.totalActions} actions`);
    return state.data;
  } catch (error) {
    console.warn(error.message);
    if (state.data.source === "loading") {
      state.data = emptyData("empty");
      state.loading.active = false;
      render();
    }
    if (!silent) toast("Collected snapshot could not be loaded.");
  }
}

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function runBacklogRefresh(org, { loadReports = true, onProgress = setLoading } = {}) {
  onProgress(true, `Refreshing ${org}`, "Queueing the authenticated GitHub collector…");
  try {
    const response = await fetch("/api/backlog/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ org })
    });
    const request = await response.json();
    if (!response.ok) throw new Error(request.error || "Could not queue the backlog refresh.");
    toast(request.alreadyRunning ? "A backlog scan is already running…" : "Fresh GitHub backlog scan queued…");

    const deadline = Date.now() + 10 * 60 * 1000;
    while (Date.now() < deadline) {
      await wait(2_000);
      const statusResponse = await fetch("/api/backlog/refresh/status");
      if (statusResponse.status === 404) continue;
      const status = await statusResponse.json();
      if (!statusResponse.ok) throw new Error(status.error || "Could not read refresh status.");
      if (status.state === "running" && status.org === request.org) {
        onProgress(true, `Refreshing ${request.org}`, "Collecting stale issues, authored PRs, review requests, comments, and scores…");
      } else {
        onProgress(true, `Refreshing ${request.org}`, "Waiting for the collector to start…");
      }

      const matchesRequest = request.requestId && status.completedRequestId === request.requestId;
      const completedExistingRun = !request.requestId && status.lastCompletedAt && status.lastCompletedAt !== request.baselineCompletedAt;
      if (matchesRequest || completedExistingRun) {
        if (loadReports) await Promise.all([
          loadLatestSnapshot({ silent: true, org: request.org }),
          loadLatestTestHealth({ silent: true, org: request.org }),
          loadLatestContainerSecurity({ silent: true, org: request.org }),
          loadContainerScanStatus({ silent: true, syncEditor: true, org: request.org })
        ]);
        return { org: request.org, completed: true };
      }
      if (request.requestId && status.failedRequestId === request.requestId) {
        throw new Error(status.lastError || "The backlog refresh failed.");
      }
      if (!request.requestId && status.state === "error") {
        throw new Error(status.lastError || "The running backlog refresh failed.");
      }
      if (status.state === "deferred" && (!request.requestId || status.activeRequestId === request.requestId)) {
        const retry = status.nextRunAt ? ` Retry ${relativeTimeFuture(status.nextRunAt)}.` : "";
        return { org: request.org, deferred: true, message: `GitHub rate budget is protected, so this organization is queued but not saved yet.${retry}` };
      }
    }
    throw new Error(loadReports ? "The refresh is still running. The dashboard will load it automatically when ready."
      : "Collection is still running. The organization will appear in Saved organizations when ready.");
  } finally {
    onProgress(false);
  }
}

async function requestBacklogRefresh() {
  const button = byId("refreshButton");
  button.disabled = true;
  button.classList.add("refreshing");
  button.setAttribute("aria-busy", "true");
  button.title = "Refreshing stale issues, PRs, and reviews…";

  try {
    const result = await runBacklogRefresh(state.org || state.data.org);
    if (result.deferred) return void toast(result.message);
    toast(`Backlog refreshed · ${state.data.summary.totalActions} current actions`);
  } catch (error) {
    console.warn(error.message);
    toast(error.message);
  } finally {
    button.disabled = false;
    button.classList.remove("refreshing");
    button.removeAttribute("aria-busy");
    button.title = "Refresh stale issues, PRs, and reviews now";
  }
}

async function loadPolicy() {
  try {
    const response = await fetch("/api/policy");
    const policy = await response.json();
    if (!response.ok) throw new Error(policy.error || "Could not load scoring policy.");
    state.policy = policy;
    render();
  } catch (error) {
    console.warn(error.message);
  }
}

function exportCsv() {
  const rows = [["owner","login","bucket","repository","number","title","age_days","age_basis","age_reference_at","severity","ghost","bot_touches","bot_actors","last_bot_touch","repo_policy","score","url"]];
  visiblePeople().forEach((person) => person.items.forEach((item) => rows.push([
    person.name, person.login, item.kind, item.repository, item.number, item.title, item.age,
    item.ageBasis || "last_update", item.ageReferenceAt || item.updatedAt || "", item.level, item.ghost, item.interaction?.botTouches || 0,
    (item.interaction?.botActors || []).map((actor) => `${actor.login}:${actor.count}`).join("|"),
    item.interaction?.lastTargetBot?.at || "", item.repoPolicy?.tier || "standard", item.score, item.url
  ])));
  const csv = rows.map((row) => row.map((cell) => `"${String(cell).replaceAll('"','""')}"`).join(",")).join("\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "backlog-atlas-neglect-report.csv";
  link.click();
  URL.revokeObjectURL(url);
  toast("Accountability exported. Conveniently portable.");
}

all("[data-filter]").forEach((button) => button.addEventListener("click", () => {
  all("[data-filter]").forEach((entry) => entry.classList.remove("active"));
  button.classList.add("active");
  state.filter = button.dataset.filter;
  renderPeople();
}));
byId("calendarPreviousMonth").addEventListener("click", () => changeCalendarPeriod(-1));
byId("calendarNextMonth").addEventListener("click", () => changeCalendarPeriod(1));
all("[data-calendar-view]").forEach((button) => button.addEventListener("click", () => {
  if (button.dataset.calendarView === state.backlogCalendar.view) return;
  loadBacklogCalendar({ view: button.dataset.calendarView });
}));
byId("calendarHeatmapDays").addEventListener("click", (event) => {
  const day = event.target.closest("[data-calendar-date]");
  if (!day) return;
  state.backlogCalendar.selectedDate = day.dataset.calendarDate;
  state.backlogCalendar.selectedSeverity = day.dataset.calendarSeverity;
  renderBacklogCalendar();
});
byId("personHistoryPreviousMonth").addEventListener("click", () => changePersonHistoryPeriod(-1));
byId("personHistoryNextMonth").addEventListener("click", () => changePersonHistoryPeriod(1));
all("[data-person-history-view]").forEach((button) => button.addEventListener("click", () => {
  if (button.dataset.personHistoryView === state.personHistory.view) return;
  loadPersonHistory({ view: button.dataset.personHistoryView });
}));
byId("personHistoryHeatmapDays").addEventListener("click", (event) => {
  const cell = event.target.closest("[data-person-history-date]");
  if (!cell) return;
  state.personHistory.selectedDate = cell.dataset.personHistoryDate;
  state.personHistory.selectedMetric = cell.dataset.personHistoryMetric;
  renderPersonHistory();
});
byId("backlogSort").addEventListener("change", (event) => {
  state.backlogSort = event.target.value;
  renderPeople();
});
all("[data-ci-filter]").forEach((button) => button.addEventListener("click", () => {
  all("[data-ci-filter]").forEach((entry) => entry.classList.remove("active"));
  button.classList.add("active");
  state.testHealthFilter = button.dataset.ciFilter;
  renderTestHealth();
}));
all("[data-security-filter]").forEach((button) => button.addEventListener("click", () => {
  all("[data-security-filter]").forEach((entry) => entry.classList.remove("active"));
  button.classList.add("active");
  state.containerSecurityFilter = button.dataset.securityFilter;
  renderContainerSecurity();
}));
byId("containerSecurityRows").addEventListener("click", (event) => {
  const button = event.target.closest("[data-security-details]");
  if (!button) return;
  const packageName = button.dataset.securityDetails;
  state.containerSecurityExpandedPackage = state.containerSecurityExpandedPackage === packageName ? null : packageName;
  renderContainerSecurity();
  loadContainerFindingDetails();
});
all("[data-repository-filter]").forEach((button) => button.addEventListener("click", () => {
  all("[data-repository-filter]").forEach((entry) => entry.classList.remove("active"));
  button.classList.add("active");
  state.repositoryFilter = button.dataset.repositoryFilter;
  renderRepositories();
}));
byId("repositorySort").addEventListener("change", (event) => {
  state.repositorySort = event.target.value;
  renderRepositories();
});
byId("testHealthAuditForm").addEventListener("submit", saveTestHealthAuditSchedule);
byId("runTestHealthAudit").addEventListener("click", runTestHealthAuditNow);
byId("containerScanForm").addEventListener("submit", saveContainerScanSchedule);
byId("runContainerScan").addEventListener("click", runContainerScanNow);
byId("containerScanPackage").addEventListener("change", applyContainerScanAccess);
let searchRenderFrame = null;
byId("searchInput").addEventListener("input", (event) => {
  state.search = event.target.value;
  if (searchRenderFrame !== null) cancelAnimationFrame(searchRenderFrame);
  searchRenderFrame = requestAnimationFrame(() => {
    searchRenderFrame = null;
    renderSearchResults();
  });
});
byId("searchInput").addEventListener("focus", () => {
  if (state.search.trim()) renderSearchResults();
});
byId("searchResults").addEventListener("click", (event) => {
  const person = event.target.closest("[data-search-person]");
  if (person) {
    closeSearch({ clear: true });
    selectMember(person.dataset.searchPerson, { historyMode: "push" });
    return;
  }
  const repository = event.target.closest("[data-search-repository]");
  if (repository) {
    closeSearch({ clear: true });
    openRepositoryDetail(repository.dataset.searchRepository);
    return;
  }
  if (event.target.closest("[data-search-item]")) closeSearch({ clear: true });
});
document.addEventListener("pointerdown", (event) => {
  if (!event.target.closest("#globalSearch")) closeSearch();
  if (!event.target.closest("[data-organization-actions]")) closeOrganizationMenus();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    const menu = one("[data-organization-actions][open]");
    if (menu) {
      event.preventDefault();
      closeOrganizationMenus();
      menu.querySelector("summary").focus();
      return;
    }
  }
  const input = byId("searchInput");
  const panel = byId("searchResults");
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    if (!byId("homePage").hidden) return;
    event.preventDefault();
    input.focus();
    if (state.search.trim()) renderSearchResults();
    return;
  }
  if (event.key === "Escape" && !panel.hidden) {
    event.preventDefault();
    closeSearch();
    input.focus();
    return;
  }
  if (event.key === "ArrowDown" && event.target === input && !panel.hidden) {
    event.preventDefault();
    panel.querySelector(".search-result")?.focus();
    return;
  }
  const current = event.target.closest?.(".search-result");
  if (!current || !["ArrowDown", "ArrowUp"].includes(event.key)) return;
  event.preventDefault();
  const entries = [...panel.querySelectorAll(".search-result")];
  const currentIndex = entries.indexOf(current);
  const nextIndex = event.key === "ArrowDown"
    ? (currentIndex + 1) % entries.length
    : (currentIndex - 1 + entries.length) % entries.length;
  entries[nextIndex]?.focus();
});
byId("navHome").addEventListener("click", () => openHomePage());
byId("navNeglect").addEventListener("click", () => openBacklogPage());
byId("openSettings").addEventListener("click", () => openOrganizationSetup());
byId("homeSetupButton").addEventListener("click", () => openOrganizationSetup());
byId("homeOrganizations").addEventListener("click", (event) => {
  if (!state.adminSession.authenticated) return;
  const menu = event.target.closest("[data-organization-actions]");
  if (!menu) return;
  closeOrganizationMenus(menu);
  const org = menu.dataset.organizationActions;
  const action = event.target.closest("[data-organization-action]")?.dataset.organizationAction;
  if (action === "credential") {
    menu.open = false;
    openOrganizationSetup({ org });
  } else if (action === "remove") {
    removeSavedOrganization(org, menu);
  }
});
byId("settingsForm").addEventListener("submit", (event) => {
  event.preventDefault();
  if (state.adminSession.authenticated && state.organizationSettingsOrg) saveGithubAuth().catch(() => {});
  else if (state.adminSession.authenticated) loadLive();
  else if (state.adminSession.configured === true) loginAdministrator();
  else if (state.adminSession.configured === false) setupAdministrator();
});
byId("adminLoginButton").addEventListener("click", loginAdministrator);
byId("adminSetupButton").addEventListener("click", setupAdministrator);
byId("adminLogoutButton").addEventListener("click", logoutAdministrator);
byId("saveGithubTokenButton").addEventListener("click", () => {
  saveGithubAuth().catch(() => {});
});
byId("disconnectGithubButton").addEventListener("click", disconnectGithubAuth);
byId("orgInput").addEventListener("input", () => {
  githubAuthRevision += 1;
  byId("githubTokenInput").value = "";
  byId("githubAuthError").textContent = "";
  renderGithubAuthStatus({ configured: false });
});
byId("orgInput").addEventListener("change", loadGithubAuthStatus);
all("[data-close-settings]").forEach((button) => button.addEventListener("click", () => {
  const menu = all("[data-organization-actions]").find((entry) => !entry.hidden && entry.dataset.organizationActions === state.organizationSettingsOrg);
  closeOrganizationSetup();
  (menu?.querySelector("summary") || byId("homeSetupButton")).focus();
}));
byId("navSettings").addEventListener("click", () => openSettingsPage());
byId("navHealth").addEventListener("click", () => openRepositoryHealthPage());
byId("navMembers").addEventListener("click", () => {
  state.selectedMemberLogin = null;
  state.personHistory = { ...state.personHistory, login: null, data: null, loading: false, error: null, selectedDate: null };
  updatePersonUrl(null, "replace");
  renderMembers();
  openMembersPage();
});
byId("navOrganization").addEventListener("click", () => {
  state.selectedMemberLogin = null;
  state.personHistory = { ...state.personHistory, login: null, data: null, loading: false, error: null, selectedDate: null };
  updatePersonUrl(null, "replace");
  renderMembers();
  openOrganizationPage();
});
all("[data-schedule-day]").forEach((button) => button.addEventListener("click", () => {
  updateScheduleEditor(button.dataset.scheduleDay, byId("scheduleTime").value, byId("scheduleTimezone").value);
}));
byId("scheduleTime").addEventListener("input", () => {
  updateScheduleEditor(byId("settingsPage").dataset.day, byId("scheduleTime").value, byId("scheduleTimezone").value);
});
byId("scheduleTimezone").addEventListener("change", () => {
  updateScheduleEditor(byId("settingsPage").dataset.day, byId("scheduleTime").value, byId("scheduleTimezone").value);
});
byId("scheduleForm").addEventListener("submit", (event) => {
  event.preventDefault();
  saveSchedule();
});
byId("saveChatWebhookButton").addEventListener("click", saveGoogleChatWebhook);
byId("disconnectChatButton").addEventListener("click", disconnectGoogleChat);
byId("testChatButton").addEventListener("click", sendGoogleChatTest);
byId("sendChatOverallButton").addEventListener("click", sendGoogleChatOverall);
byId("saveChatRecipientsButton").addEventListener("click", saveGoogleChatRecipients);
byId("chatRecipientSearch").addEventListener("input", filterChatRecipients);
byId("saveGmailButton").addEventListener("click", saveGmailConfig);
byId("disconnectGmailButton").addEventListener("click", disconnectGmail);
byId("sendGmailSampleButton").addEventListener("click", sendGmailPersonSample);
byId("sendGmailManagerSampleButton").addEventListener("click", sendGmailManagerSample);
all("[data-health-scroll]").forEach((button) => button.addEventListener("click", () => {
  setActiveNav("navHealth");
  byId(button.dataset.healthScroll).scrollIntoView({ behavior: "smooth", block: "start" });
}));
let scrollSpyFrame = null;
window.addEventListener("scroll", () => {
  if (scrollSpyFrame !== null) return;
  scrollSpyFrame = requestAnimationFrame(() => {
    scrollSpyFrame = null;
    if (byId("settingsPage").hidden && byId("repositoryHealthSection").hidden && byId("organizationPage").hidden && !one("dialog[open]")) updateActiveNavFromScroll();
  });
}, { passive: true });
byId("exportButton").addEventListener("click", exportCsv);
byId("peopleList").addEventListener("click", (event) => {
  const button = event.target.closest("[data-expand-key]");
  if (!button) return;
  const key = button.dataset.expandKey;
  if (state.expandedBuckets.has(key)) state.expandedBuckets.delete(key);
  else state.expandedBuckets.add(key);
  renderPeople();
});
byId("membersGrid").addEventListener("click", (event) => {
  const button = event.target.closest("[data-member-login]");
  if (!button) return;
  selectMember(button.dataset.memberLogin, { historyMode: "push" });
});
byId("personDashboardBack").addEventListener("click", () => {
  selectMember(null, { historyMode: "push" });
  byId("organizationPage").scrollTo({ top: 0, behavior: "smooth" });
});
byId("repositoryRows").addEventListener("click", (event) => {
  const button = event.target.closest("[data-repository-name]");
  if (!button) return;
  openRepositoryDetail(button.dataset.repositoryName);
});
byId("repositoryDetail").addEventListener("click", (event) => {
  if (!event.target.closest("[data-close-repository]")) return;
  byId("repositoryDetailDialog").close();
});
byId("repositoryDetailDialog").addEventListener("close", () => {
  state.selectedRepository = null;
  renderRepositories();
});
for (const dialogId of ["repositoryDetailDialog"]) {
  const dialog = byId(dialogId);
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const bounds = dialog.getBoundingClientRect();
    const inside = event.clientX >= bounds.left && event.clientX <= bounds.right
      && event.clientY >= bounds.top && event.clientY <= bounds.bottom;
    if (!inside) dialog.close();
  });
}
byId("refreshButton").addEventListener("click", requestBacklogRefresh);
byId("mobileMenu").addEventListener("click", () => one(".sidebar").classList.toggle("open"));
window.addEventListener("popstate", () => {
  state.selectedMemberLogin = personLoginFromUrl();
  renderMembers();
  syncDedicatedPageFromLocation();
  if (state.selectedMemberLogin) loadPersonHistory({ login: state.selectedMemberLogin });
});

function startDashboardReports() {
  if (dashboardStarted) return;
  dashboardStarted = true;
  if (!hydrateReportCache()) render();
  populateTimezoneOptions(state.testHealthAudit.schedule.timezone, "testHealthAuditTimezone");
  Promise.allSettled([
    loadPolicy(), loadLatestSnapshot({ fallbackToLatest: !organizationFromUrl }), loadLatestTestHealth(), loadLatestContainerSecurity(),
    loadSchedule(), loadBacklogCalendar(), loadTestHealthAuditStatus({ syncEditor: true }), loadContainerScanStatus({ syncEditor: true })
  ]);
}

syncDedicatedPageFromLocation();
loadAdminSession();
const dashboardVisible = () => byId("homePage").hidden;
setInterval(() => { if (dashboardVisible()) loadLatestTestHealth({ silent: true }); }, CI_REFRESH_INTERVAL);
setInterval(() => {
  if (dashboardVisible()) loadLatestSnapshot({ silent: true });
  else loadOrganizations();
}, BACKLOG_SNAPSHOT_POLL_INTERVAL);
setInterval(() => { if (dashboardVisible()) loadTestHealthAuditStatus(); }, TEST_HEALTH_AUDIT_POLL_INTERVAL);
setInterval(() => { if (dashboardVisible()) loadContainerScanStatus(); }, CONTAINER_SCAN_POLL_INTERVAL);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  if (!dashboardVisible()) return void loadOrganizations();
  loadContainerScanStatus({ silent: true });
  loadLatestContainerSecurity({ silent: true });
});
