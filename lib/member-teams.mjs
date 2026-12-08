const TEAM_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9_-]{0,98}[a-z0-9])?$/;
export const TEAM_CATEGORY_ALIASES = Object.freeze({ ci: "sre" });
export const OUTSOURCE_TEAM = Object.freeze({
  slug: "outsource",
  name: "Outsource",
  url: null,
  parentSlug: null
});

export function normalizeTeamSlug(value, { optional = true } = {}) {
  const slug = String(value || "").trim().toLowerCase();
  if (!slug && optional) return null;
  if (!TEAM_SLUG_PATTERN.test(slug)) throw new Error("Primary team must use a valid GitHub team slug.");
  return TEAM_CATEGORY_ALIASES[slug] || slug;
}

function normalizedTeam(team = {}) {
  const sourceSlug = String(team.slug || "").trim().toLowerCase();
  const slug = normalizeTeamSlug(team.slug, { optional: false });
  const aliased = sourceSlug !== slug;
  return {
    slug,
    name: aliased ? "SRE" : String(team.name || slug).trim() || slug,
    url: aliased ? null : team.url || null,
    parentSlug: team.parentSlug ? normalizeTeamSlug(team.parentSlug) : null
  };
}

function teamCatalog(snapshot) {
  const entries = [
    ...(snapshot?.membership?.teams?.catalog || []),
    ...(snapshot?.members || []).flatMap((member) => member.teams || [])
  ];
  return [...new Map(entries.map((team) => {
    const normalized = normalizedTeam(team);
    return [normalized.slug, normalized];
  })).values()].sort((left, right) => left.name.localeCompare(right.name) || left.slug.localeCompare(right.slug));
}

function preferenceMap(preferences = []) {
  return new Map(preferences
    .filter((entry) => entry?.githubLogin && entry?.primaryTeamSlug)
    .map((entry) => [String(entry.githubLogin).toLowerCase(), {
      slug: normalizeTeamSlug(entry.primaryTeamSlug, { optional: false }),
      updatedAt: entry.updatedAt || null
    }]));
}

export function applyMemberTeamPreferences(snapshot, preferences = []) {
  if (!snapshot || typeof snapshot !== "object") return snapshot;
  const catalog = teamCatalog(snapshot);
  const catalogBySlug = new Map(catalog.map((team) => [team.slug, team]));
  const preferredByLogin = preferenceMap(preferences);
  const preferencesUpdatedAt = preferences.reduce((latest, preference) => {
    if (!preference?.updatedAt) return latest;
    return !latest || Date.parse(preference.updatedAt) > Date.parse(latest) ? preference.updatedAt : latest;
  }, null);

  const members = (snapshot.members || []).map((member) => {
    const memberships = [...new Map((member.teams || []).map((team) => {
      const normalized = normalizedTeam(team);
      return [normalized.slug, normalized];
    })).values()].sort((left, right) => left.name.localeCompare(right.name) || left.slug.localeCompare(right.slug));
    const preference = preferredByLogin.get(String(member.login || "").toLowerCase()) || null;
    const automaticPrimary = memberships[0] || null;
    const primary = preference
      ? catalogBySlug.get(preference.slug) || memberships.find((team) => team.slug === preference.slug) || {
        slug: preference.slug,
        name: preference.slug,
        url: null,
        parentSlug: null
      }
      : automaticPrimary;
    return {
      ...member,
      teams: memberships,
      teamClassification: {
        primary: primary || OUTSOURCE_TEAM,
        source: preference ? "admin" : automaticPrimary ? "github" : "fallback",
        overrideSlug: preference?.slug || null,
        memberships
      }
    };
  });

  return {
    ...snapshot,
    members,
    membership: {
      ...snapshot.membership,
      teams: {
        available: Boolean(snapshot.membership?.teams?.available),
        evidenceComplete: Boolean(snapshot.membership?.teams?.evidenceComplete),
        visibleTeams: catalog.length,
        mappedMembers: members.filter((member) => member.teams.length > 0).length,
        memberships: members.reduce((sum, member) => sum + member.teams.length, 0),
        warning: snapshot.membership?.teams?.warning || null,
        catalog
      }
    },
    teamPreferencesUpdatedAt: preferencesUpdatedAt
  };
}
