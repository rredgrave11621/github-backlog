import { mapLimit, pagedGet } from "./gh-client.mjs";

const PERMISSION_ORDER = { admin: 5, maintain: 4, push: 3, triage: 2, pull: 1, none: 0 };

function repositoryKey(value) {
  return String(value || "").toLowerCase();
}

function strongestPermission(permissions = {}) {
  return Object.keys(PERMISSION_ORDER)
    .filter((permission) => permissions?.[permission])
    .sort((left, right) => PERMISSION_ORDER[right] - PERMISSION_ORDER[left])[0] || "none";
}

function accessFailure(error) {
  const message = error instanceof Error ? error.message : String(error || "GitHub did not return this evidence.");
  if (/HTTP 403|must have .* access|forbidden/i.test(message)) {
    return { code: "forbidden", message: "GitHub requires additional repository access to list admin candidates." };
  }
  if (/HTTP 404|not found/i.test(message)) {
    return { code: "not-visible", message: "GitHub did not expose repository admin candidates to this token." };
  }
  return { code: "request-failed", message: "GitHub could not return repository admin candidates during this scan." };
}

function adminEvidence(entries, failure = null) {
  if (failure) return { status: "unavailable", evidenceComplete: false, candidates: [], failure };
  const candidates = [...new Map((entries || [])
    .filter((entry) => entry?.login)
    .map((entry) => [entry.login.toLowerCase(), {
      login: entry.login,
      avatarUrl: entry.avatar_url || null,
      url: entry.html_url || null,
      roleName: entry.role_name || "admin"
    }])).values()].sort((left, right) => left.login.localeCompare(right.login));
  return {
    status: candidates.length === 0 ? "none" : candidates.length === 1 ? "single" : "multiple",
    evidenceComplete: true,
    candidates
  };
}

function teamEvidence(entries, evidenceComplete) {
  const teams = [...new Map((entries || []).map((entry) => [entry.slug.toLowerCase(), entry])).values()]
    .sort((left, right) => (PERMISSION_ORDER[right.permission] || 0) - (PERMISSION_ORDER[left.permission] || 0)
      || left.slug.localeCompare(right.slug));
  return {
    status: teams.length === 0 ? evidenceComplete ? "none" : "unavailable" : teams.length === 1 ? "single" : "multiple",
    evidenceComplete,
    teams
  };
}

export function resolveRepositoryOwnership({ adminEntries = [], adminFailure = null, teamEntries = [], teamEvidenceComplete = true } = {}) {
  return {
    version: 1,
    scope: "token-visible",
    admin: adminEvidence(adminEntries, adminFailure),
    teams: teamEvidence(teamEntries, teamEvidenceComplete)
  };
}

async function collectTeamAssignments({ org, repositories, concurrency, pagedGetFn }) {
  const repositoryNames = new Set(repositories.map((repository) => repositoryKey(repository.fullName)));
  const assignments = new Map([...repositoryNames].map((name) => [name, []]));
  const memberAssignments = new Map();
  let teams;
  try {
    teams = await pagedGetFn(`orgs/${org}/teams`, {}, 10);
  } catch (error) {
    return {
      assignments,
      memberAssignments,
      catalog: [],
      evidenceComplete: false,
      memberEvidenceComplete: false,
      visibleTeams: 0,
      repositoryLinks: 0,
      memberLinks: 0,
      failures: [{ team: null, ...accessFailure(error) }],
      memberFailures: [{ team: null, ...accessFailure(error) }]
    };
  }

  const failures = [];
  const memberFailures = [];
  let repositoryLinks = 0;
  let memberLinks = 0;
  const catalog = teams
    .filter((team) => team?.slug)
    .map((team) => ({
      slug: team.slug,
      name: team.name || team.slug,
      description: team.description || null,
      url: team.html_url || null,
      parentSlug: team.parent?.slug || null
    }))
    .sort((left, right) => left.name.localeCompare(right.name) || left.slug.localeCompare(right.slug));
  await mapLimit(teams, concurrency, async (team) => {
    if (!team?.slug) return;
    const teamSummary = {
      slug: team.slug,
      name: team.name || team.slug,
      description: team.description || null,
      url: team.html_url || null,
      parentSlug: team.parent?.slug || null
    };
    try {
      const teamRepositories = await pagedGetFn(`orgs/${org}/teams/${team.slug}/repos`, {}, 10);
      for (const repository of teamRepositories) {
        const fullName = repository.full_name || `${org}/${repository.name || ""}`;
        const key = repositoryKey(fullName);
        if (!assignments.has(key)) continue;
        assignments.get(key).push({
          ...teamSummary,
          permission: strongestPermission(repository.permissions)
        });
        repositoryLinks += 1;
      }
    } catch (error) {
      failures.push({ team: team.slug, ...accessFailure(error) });
    }
    try {
      const teamMembers = await pagedGetFn(`orgs/${org}/teams/${team.slug}/members`, { role: "all" }, 10);
      for (const member of teamMembers) {
        if (!member?.login) continue;
        const login = member.login.toLowerCase();
        if (!memberAssignments.has(login)) memberAssignments.set(login, []);
        memberAssignments.get(login).push(teamSummary);
        memberLinks += 1;
      }
    } catch (error) {
      memberFailures.push({ team: team.slug, ...accessFailure(error) });
    }
  });

  for (const [login, memberships] of memberAssignments) {
    memberAssignments.set(login, [...new Map(memberships.map((team) => [team.slug.toLowerCase(), team])).values()]
      .sort((left, right) => left.name.localeCompare(right.name) || left.slug.localeCompare(right.slug)));
  }

  return {
    assignments,
    memberAssignments,
    catalog,
    evidenceComplete: failures.length === 0,
    memberEvidenceComplete: memberFailures.length === 0,
    visibleTeams: teams.length,
    repositoryLinks,
    memberLinks,
    failures,
    memberFailures
  };
}

async function collectAdminAssignments({ repositories, concurrency, pagedGetFn, onProgress }) {
  let completed = 0;
  const results = await mapLimit(repositories, concurrency, async (repository) => {
    try {
      const entries = await pagedGetFn(`repos/${repository.fullName}/collaborators`, {
        affiliation: "direct",
        permission: "admin"
      }, 10);
      return [repositoryKey(repository.fullName), { entries, failure: null }];
    } catch (error) {
      return [repositoryKey(repository.fullName), { entries: [], failure: accessFailure(error) }];
    } finally {
      completed += 1;
      onProgress({
        stage: "repository-ownership",
        current: completed,
        total: repositories.length,
        message: "Reading token-visible repository admins and teams…"
      });
    }
  });
  return new Map(results);
}

export async function collectRepositoryOwnership({
  org,
  repositories,
  concurrency = 6,
  onProgress = () => {},
  pagedGetFn = pagedGet
}) {
  if (!org) throw new Error("Organization is required for repository ownership evidence.");
  if (!Array.isArray(repositories)) throw new Error("Repository inventory is required for ownership evidence.");

  const [teamResult, adminAssignments] = await Promise.all([
    collectTeamAssignments({ org, repositories, concurrency, pagedGetFn }),
    collectAdminAssignments({ repositories, concurrency, pagedGetFn, onProgress })
  ]);

  const enriched = repositories.map((repository) => {
    const key = repositoryKey(repository.fullName);
    const admin = adminAssignments.get(key) || {
      entries: [],
      failure: { code: "request-failed", message: "Repository admin evidence was not collected." }
    };
    return {
      ...repository,
      ownership: resolveRepositoryOwnership({
        adminEntries: admin.entries,
        adminFailure: admin.failure,
        teamEntries: teamResult.assignments.get(key) || [],
        teamEvidenceComplete: teamResult.evidenceComplete
      })
    };
  });

  const summary = {
    repositories: enriched.length,
    adminSingle: enriched.filter((repository) => repository.ownership.admin.status === "single").length,
    adminMultiple: enriched.filter((repository) => repository.ownership.admin.status === "multiple").length,
    adminNone: enriched.filter((repository) => repository.ownership.admin.status === "none").length,
    adminUnavailable: enriched.filter((repository) => repository.ownership.admin.status === "unavailable").length,
    withTeams: enriched.filter((repository) => repository.ownership.teams.teams.length > 0).length,
    withoutTeams: enriched.filter((repository) => repository.ownership.teams.status === "none").length,
    teamsUnavailable: enriched.filter((repository) => repository.ownership.teams.status === "unavailable").length,
    visibleTeams: teamResult.visibleTeams,
    repositoryTeamLinks: teamResult.repositoryLinks
  };

  return {
    repositories: enriched,
    memberTeams: teamResult.memberAssignments,
    teamDirectory: {
      catalog: teamResult.catalog,
      evidenceComplete: teamResult.memberEvidenceComplete,
      failures: teamResult.memberFailures
    },
    summary,
    collection: {
      source: "github-rest-api",
      scope: "token-visible",
      teamEvidenceComplete: teamResult.evidenceComplete,
      teamFailures: teamResult.failures,
      memberTeamEvidenceComplete: teamResult.memberEvidenceComplete,
      memberTeamFailures: teamResult.memberFailures,
      memberTeamLinks: teamResult.memberLinks
    }
  };
}
