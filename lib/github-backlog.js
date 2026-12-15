import { auditReport, computeSummary } from "./report-core.js";
import { classifyRepository, loadPolicy } from "./policy.js";
import { ghJson, mapLimit, pagedGet, verifyGhAuth, withGithubOrganization } from "./gh-client.js";
import { githubOrganizationForTargets } from "./github-credentials.js";
import { collectRepositoryOwnership } from "./repository-ownership.js";

const LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const ORG_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9])?$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const MEMBER_ACTIVITY_WINDOW_DAYS = 365;
export const activePolicy = loadPolicy();

export function daysSince(dateValue, referenceTime = Date.now()) {
  return Math.max(0, Math.floor((referenceTime - new Date(dateValue).getTime()) / 86_400_000));
}

export function getRepoPolicy(repository) {
  return classifyRepository(repository, activePolicy);
}

export function getSeverity(age, policy) {
  if (age < activePolicy.severity.warn.minimumAgeDays) return "new";
  if (age >= activePolicy.severity.nuke.minimumAgeDays) return "nuke";
  if (policy.minimumSeverity === "nuke") return "nuke";
  if (policy.minimumSeverity === "crit") return "crit";
  if (age >= activePolicy.severity.crit.minimumAgeDays) return "crit";
  return "warn";
}

export function getItemScore(age, policy, ghost) {
  const level = getSeverity(age, policy);
  if (level === "new") return 0;
  const base = activePolicy.severity[level].points;
  return Math.round(base * policy.multiplier * (ghost ? activePolicy.ghost.multiplier : 1));
}

export { verifyGhAuth };

async function searchIssues(query) {
  const items = [];
  let totalCount = 0;

  for (let page = 1; page <= 10; page += 1) {
    const response = await ghJson([
      "api",
      "-X", "GET",
      "search/issues",
      "-f", `q=${query}`,
      "-f", "per_page=100",
      "-f", `page=${page}`
    ]);
    totalCount = response.total_count || totalCount;
    const pageItems = response.items || [];
    items.push(...pageItems);
    if (pageItems.length < 100) break;
  }

  return { items, totalCount, truncated: totalCount > items.length };
}

export async function listRepositories(org) {
  const repositories = await pagedGet(`orgs/${org}/repos`, {
    type: "all",
    sort: "full_name",
    direction: "asc"
  }, 100, { org });
  return repositories.map((repo) => ({
      name: repo.name,
      fullName: repo.full_name,
      url: repo.html_url,
      visibility: repo.visibility || (repo.private ? "private" : "public"),
      fork: Boolean(repo.fork),
      archived: Boolean(repo.archived),
      disabled: Boolean(repo.disabled),
      defaultBranch: repo.default_branch || "",
      language: repo.language || null,
      sizeKb: repo.size || 0,
      policy: getRepoPolicy(repo.full_name)
    }));
}

export function normalizeOrganizationMembers(entries = []) {
  const members = new Map();
  for (const entry of entries) {
    const login = entry?.login?.trim();
    if (!login || !LOGIN_PATTERN.test(login)) continue;
    const key = login.toLowerCase();
    if (!members.has(key)) {
      members.set(key, {
        login,
        avatarUrl: entry.avatar_url || `https://github.com/${encodeURIComponent(login)}.png?size=80`,
        url: entry.html_url || `https://github.com/${encodeURIComponent(login)}`,
        type: entry.type || "User",
        siteAdmin: Boolean(entry.site_admin)
      });
    }
  }
  return [...members.values()].sort((a, b) => a.login.localeCompare(b.login));
}

export async function listOrganizationMembers(org) {
  const entries = await pagedGet(`orgs/${org}/members`, { filter: "all", role: "all" }, 100, { org });
  return normalizeOrganizationMembers(entries);
}

export function memberActivityFromContributions(collection, {
  createdAt = null,
  referenceTime = Date.now(),
  windowDays = MEMBER_ACTIVITY_WINDOW_DAYS
} = {}) {
  const contributionDays = (collection?.contributionCalendar?.weeks || [])
    .flatMap((week) => week.contributionDays || [])
    .filter((day) => Number(day.contributionCount || 0) > 0);
  const lastDay = contributionDays
    .map((day) => day.date)
    .filter(Boolean)
    .sort((a, b) => b.localeCompare(a))[0] || null;
  const contributionCount = Number(collection?.contributionCalendar?.totalContributions || 0);
  const restrictedContributions = Number(collection?.restrictedContributionsCount || 0);
  const hasActivity = contributionCount > 0 || restrictedContributions > 0;
  const accountAgeDays = createdAt ? daysSince(createdAt, referenceTime) : null;
  const status = hasActivity
    ? "active"
    : accountAgeDays !== null && accountAgeDays < windowDays
      ? "new-account"
      : "inactive";
  return {
    status,
    windowDays,
    lastActivityAt: lastDay ? `${lastDay}T00:00:00.000Z` : null,
    contributionCount,
    breakdown: {
      commits: Number(collection?.totalCommitContributions || 0),
      issues: Number(collection?.totalIssueContributions || 0),
      pullRequests: Number(collection?.totalPullRequestContributions || 0),
      reviews: Number(collection?.totalPullRequestReviewContributions || 0),
      restricted: restrictedContributions
    }
  };
}

function unknownMemberActivity(windowDays = MEMBER_ACTIVITY_WINDOW_DAYS) {
  return {
    status: "unknown",
    windowDays,
    lastActivityAt: null,
    contributionCount: null,
    breakdown: null
  };
}

export function summarizeMemberActivity(members = []) {
  const count = (status) => members.filter((member) => member.activity?.status === status).length;
  return {
    checked: members.filter((member) => member.activity?.status !== "unknown").length,
    active: count("active"),
    inactive: count("inactive"),
    newAccounts: count("new-account"),
    unknown: count("unknown")
  };
}

export function mergeObservedMemberActivity(members = [], observations = [], {
  referenceTime = Date.now(),
  windowDays = MEMBER_ACTIVITY_WINDOW_DAYS
} = {}) {
  const latestByLogin = new Map();
  for (const observation of observations) {
    const login = observation?.login?.toLowerCase();
    const at = observation?.at;
    if (!login || !at || daysSince(at, referenceTime) >= windowDays) continue;
    const current = latestByLogin.get(login);
    if (!current || Date.parse(at) > Date.parse(current.at)) latestByLogin.set(login, observation);
  }
  return members.map((member) => {
    const observation = latestByLogin.get(member.login.toLowerCase());
    if (!observation) return member;
    const currentLast = member.activity?.lastActivityAt;
    const lastActivityAt = !currentLast || Date.parse(observation.at) > Date.parse(currentLast)
      ? observation.at
      : currentLast;
    return {
      ...member,
      activity: {
        ...(member.activity || unknownMemberActivity(windowDays)),
        status: "active",
        windowDays,
        lastActivityAt,
        collectedInteractionObserved: true
      }
    };
  });
}

export async function collectOrganizationMemberActivity({
  org,
  members,
  concurrency = 6,
  referenceTime = Date.now(),
  windowDays = MEMBER_ACTIVITY_WINDOW_DAYS,
  onProgress = () => {}
}) {
  if (!members.length) return { members: [], failures: [], summary: summarizeMemberActivity([]) };
  const organizationQuery = "query($login:String!){organization(login:$login){id}}";
  const organizationResult = await ghJson([
    "api", "graphql", "-f", `query=${organizationQuery}`, "-F", `login=${org}`
  ]);
  const organizationId = organizationResult?.data?.organization?.id;
  if (!organizationId) throw new Error(`GitHub did not return a GraphQL node ID for ${org}.`);

  const to = new Date(referenceTime);
  const from = new Date(referenceTime - windowDays * 86_400_000);
  const activityQuery = "query($login:String!,$org:ID!,$from:DateTime!,$to:DateTime!){user(login:$login){createdAt contributionsCollection(organizationID:$org,from:$from,to:$to){contributionCalendar{totalContributions weeks{contributionDays{date contributionCount}}} totalCommitContributions totalIssueContributions totalPullRequestContributions totalPullRequestReviewContributions restrictedContributionsCount}}}";
  const failures = [];
  let completed = 0;
  onProgress({ stage: "member-activity", current: 0, total: members.length, message: "Checking member activity over the last year…" });
  const enriched = await mapLimit(members, Math.min(concurrency, 6), async (member) => {
    try {
      const result = await ghJson([
        "api", "graphql", "-f", `query=${activityQuery}`,
        "-F", `login=${member.login}`,
        "-F", `org=${organizationId}`,
        "-F", `from=${from.toISOString()}`,
        "-F", `to=${to.toISOString()}`
      ]);
      const user = result?.data?.user;
      if (!user?.contributionsCollection) throw new Error("No contribution history returned.");
      return {
        ...member,
        activity: memberActivityFromContributions(user.contributionsCollection, {
          createdAt: user.createdAt,
          referenceTime,
          windowDays
        })
      };
    } catch (error) {
      failures.push({ login: member.login, error: error.message });
      return { ...member, activity: unknownMemberActivity(windowDays) };
    } finally {
      completed += 1;
      onProgress({ stage: "member-activity", current: completed, total: members.length });
    }
  });
  return { members: enriched, failures, summary: summarizeMemberActivity(enriched) };
}

function repoFromUrl(url) {
  const match = url.match(/\/repos\/([^/]+\/[^/]+)$/);
  return match?.[1] || "unknown/repository";
}

function person(login, avatarUrl, displayName) {
  const synthetic = login === "unassigned" || login === "unknown" || login.startsWith("team-");
  return {
    id: login,
    login,
    name: displayName || login,
    avatarUrl: synthetic ? "" : avatarUrl || `https://github.com/${encodeURIComponent(login)}.png?size=80`
  };
}

export function getWorkTiming(item, staleDays = activePolicy.severity.warn.minimumAgeDays, referenceTime = Date.now()) {
  const createdAge = daysSince(item.created_at, referenceTime);
  if (createdAge < activePolicy.severity.warn.minimumAgeDays) return { ageFrom: item.created_at, ageBasis: "created" };
  const updatedAge = daysSince(item.updated_at, referenceTime);
  if (updatedAge >= staleDays) return { ageFrom: item.updated_at, ageBasis: "last_update" };
  return null;
}

export function reviewRequestTimes(timeline = []) {
  const users = new Map();
  const teams = new Map();
  const keepLatest = (map, key, value) => {
    const current = map.get(key);
    if (!current || Date.parse(value) > Date.parse(current)) map.set(key, value);
  };
  for (const event of timeline) {
    if (event?.event !== "review_requested" || !event.created_at) continue;
    const target = event.requested_reviewer?.login;
    const team = event.requested_team?.slug;
    if (target) keepLatest(users, target.toLowerCase(), event.created_at);
    if (team) keepLatest(teams, team.toLowerCase(), event.created_at);
  }
  return { users, teams };
}

function actionItem(item, kind, owner, interaction = {}, extra = {}) {
  const { ageFrom = item.updated_at, ageBasis = "last_update", ...actionExtra } = extra;
  const age = daysSince(ageFrom);
  const repository = repoFromUrl(item.repository_url);
  const policy = getRepoPolicy(repository);
  const ghost = isGhostInteraction(interaction);
  return {
    id: `${kind}-${item.repository_url}-${item.number}-${owner.id}`,
    kind,
    number: item.number,
    title: item.title,
    repository,
    url: item.html_url,
    createdAt: item.created_at,
    updatedAt: item.updated_at,
    ageReferenceAt: ageFrom,
    ageBasis,
    age,
    level: getSeverity(age, policy),
    score: getItemScore(age, policy, ghost),
    ghost,
    interaction: {
      botTouches: interaction.botTouches || 0,
      humanReplies: interaction.humanReplies || 0,
      botActors: interaction.botActors || [],
      botActivity: interaction.botActivity || [],
      lastHuman: interaction.lastHuman || null,
      lastTargetBot: interaction.lastTargetBot || null,
      incomplete: Boolean(interaction.incomplete)
    },
    repoPolicy: policy,
    labels: (item.labels || []).slice(0, 3).map((label) => ({
      name: label.name,
      color: label.color
    })),
    author: item.user?.login || "unknown",
    ...actionExtra
  };
}

function summarize(people, meta) {
  const report = {
    ...meta,
    people,
    summary: computeSummary(people)
  };
  report.audit = auditReport(report);
  return report;
}

function isTargetBot(actor) {
  const login = actor?.login?.toLowerCase().replace(/\[bot\]$/, "") || "";
  return activePolicy.ghost.bots.some((bot) => {
    const normalized = bot.toLowerCase().replace(/\[bot\]$/, "");
    return login === normalized || login.startsWith(`${normalized}-`);
  });
}

function isHuman(actor) {
  return Boolean(actor?.login) && actor.type !== "Bot" && !actor.login.endsWith("[bot]");
}

function latestEntry(entries) {
  return [...entries].sort((a, b) => Date.parse(b.at || 0) - Date.parse(a.at || 0))[0] || null;
}

export function analyzeInteractions(entries) {
  const normalized = entries
    .filter((entry) => entry?.actor?.login)
    .map((entry) => ({
      kind: entry.kind,
      at: entry.at || null,
      url: entry.url || null,
      actor: { login: entry.actor.login, type: entry.actor.type || "User" }
    }));
  const targetBots = normalized.filter((entry) => isTargetBot(entry.actor));
  const humans = normalized.filter((entry) => isHuman(entry.actor));
  const lastHuman = latestEntry(humans);
  const lastTargetBot = latestEntry(targetBots);
  const botActorMap = new Map();
  for (const entry of targetBots) {
    const key = entry.actor.login.toLowerCase().replace(/\[bot\]$/, "");
    const actor = botActorMap.get(key) || { login: entry.actor.login, count: 0, lastAt: null };
    actor.count += 1;
    if (!actor.lastAt || Date.parse(entry.at || 0) > Date.parse(actor.lastAt || 0)) actor.lastAt = entry.at;
    botActorMap.set(key, actor);
  }
  return {
    botTouches: targetBots.length,
    humanReplies: humans.length,
    botActors: [...botActorMap.values()].sort((a, b) => b.count - a.count || a.login.localeCompare(b.login)),
    botActivity: [...targetBots]
      .sort((a, b) => Date.parse(b.at || 0) - Date.parse(a.at || 0))
      .map((entry) => ({ login: entry.actor.login, kind: entry.kind, at: entry.at, url: entry.url })),
    lastHuman: lastHuman ? { login: lastHuman.actor.login, at: lastHuman.at, kind: lastHuman.kind } : null,
    lastTargetBot: lastTargetBot ? { login: lastTargetBot.actor.login, at: lastTargetBot.at, kind: lastTargetBot.kind } : null
  };
}

export function isGhostInteraction(interaction) {
  return Number(interaction?.botTouches || 0) > 0 && Number(interaction?.humanReplies || 0) === 0;
}

async function getInteraction(item) {
  const repository = repoFromUrl(item.repository_url);
  const [comments, reviews, reviewComments] = await Promise.all([
    pagedGet(`repos/${repository}/issues/${item.number}/comments`, {}, 10),
    item.pull_request ? pagedGet(`repos/${repository}/pulls/${item.number}/reviews`, {}, 10) : [],
    item.pull_request ? pagedGet(`repos/${repository}/pulls/${item.number}/comments`, {}, 10) : []
  ]);

  const entries = [
    ...comments.map((entry) => ({ kind: "comment", at: entry.created_at, actor: entry.user, url: entry.html_url })),
    ...reviews.map((entry) => ({ kind: "review", at: entry.submitted_at || entry.created_at, actor: entry.user, url: entry.html_url })),
    ...reviewComments.map((entry) => ({ kind: "review_comment", at: entry.created_at, actor: entry.user, url: entry.html_url }))
  ];
  return analyzeInteractions(entries);
}

export async function collectBacklog(options) {
  const org = githubOrganizationForTargets(options.org, options.repositories);
  return withGithubOrganization(org, () => collectScopedBacklog(options));
}

async function collectScopedBacklog({
  org,
  repositories: requestedRepositories = [],
  staleDays = activePolicy.severity.warn.minimumAgeDays,
  concurrency = 6,
  onProgress = () => {}
}) {
  if (!org && requestedRepositories.length === 0) {
    throw new Error("Add a GitHub organization or at least one owner/repository target.");
  }
  if (org && !ORG_PATTERN.test(org)) throw new Error("That GitHub organization name is not valid.");
  if (!Array.isArray(requestedRepositories) || requestedRepositories.some((repo) => !REPO_PATTERN.test(repo))) {
    throw new Error("Repository targets must use owner/repository format.");
  }
  if (!Number.isFinite(staleDays) || staleDays < 1 || staleDays > 365) {
    throw new Error("Stale days must be between 1 and 365.");
  }
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 12) {
    throw new Error("Concurrency must be an integer between 1 and 12.");
  }

  onProgress({ stage: "repositories", message: "Reading repository and member inventory…" });
  const memberInventory = org
    ? listOrganizationMembers(org)
        .then((entries) => ({ entries, error: null }))
        .catch((error) => ({ entries: [], error: error.message }))
    : Promise.resolve({ entries: [], error: null });
  const repositoryInventory = org
    ? await listRepositories(org)
    : requestedRepositories.map((fullName) => ({
        name: fullName.split("/")[1],
        fullName,
        url: `https://github.com/${fullName}`,
        visibility: "unknown",
        fork: false,
        archived: false,
        disabled: false,
        defaultBranch: "",
        language: null,
        sizeKb: 0,
        policy: getRepoPolicy(fullName)
      }));
  const requestedInventory = requestedRepositories.length
    ? repositoryInventory.filter((repo) => requestedRepositories.includes(repo.fullName))
    : repositoryInventory;
  const ownershipInventory = org
    ? collectRepositoryOwnership({
        org,
        repositories: requestedInventory,
        concurrency,
        onProgress
      })
    : Promise.resolve({
        repositories: requestedInventory,
        memberTeams: new Map(),
        teamDirectory: { catalog: [], evidenceComplete: false, failures: [] },
        summary: null,
        collection: {
          source: "unavailable",
          scope: "repository-only",
          teamEvidenceComplete: false,
          teamFailures: [],
          memberTeamEvidenceComplete: false,
          memberTeamFailures: [],
          memberTeamLinks: 0
        }
      });
  const [memberResult, ownershipResult] = await Promise.all([memberInventory, ownershipInventory]);
  let members = memberResult.entries;
  const membership = {
    available: !memberResult.error && Boolean(org),
    scope: org ? "token-visible" : "unavailable",
    returned: members.length,
    warning: memberResult.error
      ? `GitHub organization members could not be read: ${memberResult.error}`
      : org
        ? "GitHub returns memberships visible to this token; hidden memberships require appropriate organization access."
        : "Organization membership is unavailable for repository-only collections."
  };
  const teamDirectory = ownershipResult.teamDirectory || { catalog: [], evidenceComplete: false, failures: [] };
  const memberTeams = ownershipResult.memberTeams || new Map();
  members = members.map((member) => ({
    ...member,
    teams: [...(memberTeams.get(String(member.login || "").toLowerCase()) || [])]
  }));
  membership.teams = {
    available: Boolean(org) && teamDirectory.evidenceComplete,
    evidenceComplete: Boolean(teamDirectory.evidenceComplete),
    visibleTeams: teamDirectory.catalog.length,
    mappedMembers: members.filter((member) => member.teams.length > 0).length,
    memberships: members.reduce((sum, member) => sum + member.teams.length, 0),
    catalog: teamDirectory.catalog,
    warning: teamDirectory.evidenceComplete
      ? null
      : org
        ? "GitHub team membership is incomplete for this token; known memberships are preserved and members without visible team evidence appear in the Outsource fallback category."
        : "Team membership is unavailable for repository-only collections."
  };
  let memberActivityFailures = [];
  if (membership.available) {
    try {
      const activityResult = await collectOrganizationMemberActivity({ org, members, concurrency, onProgress });
      members = activityResult.members;
      memberActivityFailures = activityResult.failures;
      membership.activity = {
        source: "github-org-contributions",
        windowDays: MEMBER_ACTIVITY_WINDOW_DAYS,
        checkedAt: new Date().toISOString(),
        ...activityResult.summary
      };
    } catch (error) {
      memberActivityFailures = [{ login: null, error: error.message }];
      members = members.map((member) => ({ ...member, activity: unknownMemberActivity() }));
      membership.activity = {
        source: "unavailable",
        windowDays: MEMBER_ACTIVITY_WINDOW_DAYS,
        checkedAt: new Date().toISOString(),
        ...summarizeMemberActivity(members)
      };
    }
  }
  const selectedRepositories = ownershipResult.repositories;

  const cutoff = new Date(Date.now() - staleDays * 86_400_000).toISOString().slice(0, 10);
  onProgress({ stage: "work", message: "Reading open issues and pull requests, including the NEW grace window…" });
  let query;
  let search;
  if (requestedRepositories.length) {
    const repoQueries = requestedRepositories.flatMap((repo) => [
      `repo:${repo} is:open archived:false updated:<${cutoff} sort:updated-asc`,
      `repo:${repo} is:open archived:false updated:>=${cutoff} sort:updated-desc`
    ]);
    const searches = await mapLimit(repoQueries, Math.min(concurrency, 3), searchIssues);
    query = repoQueries.join(" | ");
    search = {
      items: searches.flatMap((result) => result.items),
      totalCount: searches.reduce((sum, result) => sum + result.totalCount, 0),
      truncated: searches.some((result) => result.truncated)
    };
  } else {
    const orgQueries = [
      `org:${org} is:open archived:false updated:<${cutoff} sort:updated-asc`,
      `org:${org} is:open archived:false updated:>=${cutoff} sort:updated-desc`
    ];
    const searches = await mapLimit(orgQueries, 2, searchIssues);
    query = orgQueries.join(" | ");
    search = {
      items: searches.flatMap((result) => result.items),
      totalCount: searches.reduce((sum, result) => sum + result.totalCount, 0),
      truncated: searches.some((result) => result.truncated)
    };
  }
  const workItems = search.items;
  const pullRequests = workItems.filter((item) => item.pull_request);
  const warnings = [];
  const failures = { interactions: [], reviewRequests: [], reviewTimelines: [], memberActivity: memberActivityFailures };
  if (search.truncated) {
    warnings.push(`GitHub issue search returned ${workItems.length} of ${search.totalCount} open matches. Narrow the collection with --repo targets.`);
  }
  if (!membership.available && membership.warning) warnings.push(membership.warning);
  if (memberActivityFailures.length) {
    warnings.push(`Member activity could not be verified for ${memberActivityFailures.length} account${memberActivityFailures.length === 1 ? "" : "s"}; those members remain visible.`);
  }
  if (!ownershipResult.collection.teamEvidenceComplete && org) {
    warnings.push("GitHub returned incomplete team-to-repository evidence; known teams are preserved and missing teams are marked unavailable.");
  }
  if (!ownershipResult.collection.memberTeamEvidenceComplete && org) {
    warnings.push("GitHub returned incomplete team-to-member evidence; known memberships are preserved and members without visible team evidence appear in the Outsource fallback category.");
  }

  onProgress({ stage: "reviews", current: 0, total: pullRequests.length, message: "Reading unanswered review requests…" });
  let reviewProgress = 0;
  const reviewRequests = await mapLimit(pullRequests, concurrency, async (item) => {
    const repository = repoFromUrl(item.repository_url);
    const key = `${repository}#${item.number}`;
    try {
      const response = await ghJson(["api", `repos/${repository}/pulls/${item.number}/requested_reviewers`]);
      let timeline = [];
      try {
        timeline = await pagedGet(`repos/${repository}/issues/${item.number}/timeline`, {}, 10);
      } catch (error) {
        failures.reviewTimelines.push({ item: key, error: error.message });
      }
      return {
        key,
        users: response.users || [],
        teams: response.teams || [],
        requestedAt: reviewRequestTimes(timeline),
        timelineIncomplete: timeline.length === 0
      };
    } catch (error) {
      failures.reviewRequests.push({ item: key, error: error.message });
      return { key, users: [], teams: [], incomplete: true };
    } finally {
      reviewProgress += 1;
      onProgress({ stage: "reviews", current: reviewProgress, total: pullRequests.length });
    }
  });

  const reviewsByItem = new Map(reviewRequests.map((entry) => [entry.key, entry]));
  const includedWorkItems = workItems.filter((item) => {
    if (getWorkTiming(item, staleDays)) return true;
    if (!item.pull_request) return false;
    const requested = reviewsByItem.get(`${repoFromUrl(item.repository_url)}#${item.number}`);
    return Boolean(requested?.users?.length || requested?.teams?.length);
  });

  onProgress({ stage: "interactions", current: 0, total: includedWorkItems.length, message: "Checking human and bot replies…" });
  let interactionProgress = 0;
  const interactions = await mapLimit(includedWorkItems, concurrency, async (item) => {
    const key = `${repoFromUrl(item.repository_url)}#${item.number}`;
    try {
      return { key, value: await getInteraction(item) };
    } catch (error) {
      failures.interactions.push({ item: key, error: error.message });
      return { key, value: { botTouches: 0, humanReplies: 0, incomplete: true } };
    } finally {
      interactionProgress += 1;
      onProgress({ stage: "interactions", current: interactionProgress, total: includedWorkItems.length });
    }
  });
  const interactionByItem = new Map(interactions.map((entry) => [entry.key, entry.value]));
  const activityObservations = includedWorkItems.flatMap((item) => {
    const interaction = interactionByItem.get(`${repoFromUrl(item.repository_url)}#${item.number}`);
    return [
      item.user?.login ? { login: item.user.login, at: item.created_at, kind: item.pull_request ? "pull_request" : "issue" } : null,
      interaction?.lastHuman ? { login: interaction.lastHuman.login, at: interaction.lastHuman.at, kind: interaction.lastHuman.kind } : null
    ].filter(Boolean);
  });
  members = mergeObservedMemberActivity(members, activityObservations);
  if (membership.activity) Object.assign(membership.activity, summarizeMemberActivity(members));
  const owners = new Map();

  function ensureOwner(identity) {
    if (!owners.has(identity.id)) owners.set(identity.id, { ...identity, items: [] });
    return owners.get(identity.id);
  }

  for (const item of workItems) {
    const repository = repoFromUrl(item.repository_url);
    const interaction = interactionByItem.get(`${repository}#${item.number}`) || {};
    const workTiming = getWorkTiming(item, staleDays);
    if (item.pull_request) {
      if (workTiming) {
        const author = item.user?.login && LOGIN_PATTERN.test(item.user.login)
          ? person(item.user.login, item.user.avatar_url)
          : person("unowned-pr", "", "Unowned PRs");
        ensureOwner(author).items.push(actionItem(item, "pull_request", author, interaction, {
          ...workTiming, action: workTiming.ageBasis === "created" ? "New pull request" : "Move PR forward"
        }));
      }

      const requested = reviewsByItem.get(`${repository}#${item.number}`);
      for (const reviewer of requested?.users || []) {
        const reviewerPerson = person(reviewer.login, reviewer.avatar_url);
        const requestedAt = requested.requestedAt?.users?.get(reviewer.login.toLowerCase()) || item.created_at;
        ensureOwner(reviewerPerson).items.push(actionItem(item, "review", reviewerPerson, interaction, {
          ageFrom: requestedAt,
          ageBasis: requested.requestedAt?.users?.has(reviewer.login.toLowerCase()) ? "review_requested" : "pull_created_fallback",
          action: "Review requested"
        }));
      }
      for (const team of requested?.teams || []) {
        const teamPerson = person(`team-${team.slug}`, "", `@${team.name || team.slug}`);
        const requestedAt = requested.requestedAt?.teams?.get(team.slug.toLowerCase()) || item.created_at;
        ensureOwner(teamPerson).items.push(actionItem(item, "review", teamPerson, interaction, {
          ageFrom: requestedAt,
          ageBasis: requested.requestedAt?.teams?.has(team.slug.toLowerCase()) ? "review_requested" : "pull_created_fallback",
          action: "Team review requested"
        }));
      }
    } else if (workTiming) {
      const assignees = item.assignees || [];
      if (!assignees.length) {
        const unassigned = person("unassigned", "", "Unassigned");
        ensureOwner(unassigned).items.push(actionItem(item, "issue", unassigned, interaction, {
          ...workTiming, action: workTiming.ageBasis === "created" ? "New issue needs an owner" : "Needs an owner"
        }));
      } else {
        for (const assignee of assignees) {
          const assigneePerson = person(assignee.login, assignee.avatar_url);
          ensureOwner(assigneePerson).items.push(actionItem(item, "issue", assigneePerson, interaction, {
            ...workTiming, action: workTiming.ageBasis === "created" ? "New assigned issue" : "Assigned issue"
          }));
        }
      }
    }
  }

  const people = [...owners.values()]
    .map((entry) => ({
      ...entry,
      neglectScore: entry.items.reduce((sum, item) => sum + item.score, 0),
      items: entry.items.sort((a, b) => b.age - a.age)
    }))
    .sort((a, b) => {
      if (a.id === "unassigned") return -1;
      if (b.id === "unassigned") return 1;
      return b.neglectScore - a.neglectScore;
    });

  return summarize(people, {
    org: org || requestedRepositories[0].split("/")[0],
    source: "live",
    generatedAt: new Date().toISOString(),
    staleDays,
    cutoff,
    repositories: selectedRepositories,
    members,
    membership,
    collection: {
      query,
      searchTotal: search.totalCount,
      searchReturned: workItems.length,
      includedWorkItems: includedWorkItems.length,
      truncated: search.truncated,
      ownership: {
        ...ownershipResult.summary,
        ...ownershipResult.collection
      },
      failures,
      warnings
    }
  });
}
