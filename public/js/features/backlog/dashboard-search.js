// Search across backlog people, repositories, and work items.
const normalize = (value) => String(value || "").toLowerCase().trim();

function matches(values, tokens) {
  const haystack = values.map(normalize).join(" ");
  return tokens.every((token) => haystack.includes(token));
}

function rank(primary, query) {
  const value = normalize(primary);
  if (value === query) return 0;
  if (value.startsWith(query)) return 1;
  if (value.split(/[^a-z0-9]+/).some((part) => part.startsWith(query))) return 2;
  return 3;
}

export function searchDashboard({ members = [], people = [], repositories = [] }, rawQuery, {
  peopleLimit = 5,
  repositoryLimit = 5,
  itemLimit = 6
} = {}) {
  const query = normalize(rawQuery);
  if (!query) return { people: [], repositories: [], items: [], total: 0 };
  const tokens = query.split(/\s+/).filter(Boolean);
  const backlogByLogin = new Map(
    people.filter((person) => person.login).map((person) => [normalize(person.login), person])
  );
  const memberByLogin = new Map(
    members.filter((member) => member.login).map((member) => [normalize(member.login), member])
  );
  const peopleIndex = new Map();

  for (const member of members) {
    if (!member.login || member.activity?.status === "inactive") continue;
    const backlog = backlogByLogin.get(normalize(member.login));
    peopleIndex.set(normalize(member.login), {
      login: member.login,
      name: member.name || backlog?.name || member.login,
      avatarUrl: member.avatarUrl || backlog?.avatarUrl || "",
      actionCount: backlog?.items?.length || 0,
      neglectScore: Number(backlog?.neglectScore || 0)
    });
  }
  for (const person of people) {
    if (!person.login || memberByLogin.get(normalize(person.login))?.activity?.status === "inactive") continue;
    if (!peopleIndex.has(normalize(person.login))) {
      peopleIndex.set(normalize(person.login), {
        login: person.login,
        name: person.name || person.login,
        avatarUrl: person.avatarUrl || "",
        actionCount: person.items?.length || 0,
        neglectScore: Number(person.neglectScore || 0)
      });
    }
  }

  const matchedPeople = [...peopleIndex.values()]
    .filter((person) => matches([person.login, person.name], tokens))
    .sort((left, right) => rank(left.login, query) - rank(right.login, query)
      || right.actionCount - left.actionCount || left.login.localeCompare(right.login));

  const matchedRepositories = repositories
    .filter((repository) => matches([
      repository.fullName, repository.name, repository.language, repository.visibility,
      ...(repository.ownership?.admin?.candidates || []).map((entry) => entry.login),
      ...(repository.ownership?.teams?.teams || []).flatMap((entry) => [entry.slug, entry.name])
    ], tokens))
    .sort((left, right) => rank(left.name || left.fullName, query) - rank(right.name || right.fullName, query)
      || left.fullName.localeCompare(right.fullName));

  const itemIndex = new Map();
  for (const person of people) {
    for (const item of person.items || []) {
      const key = item.url || `${item.repository}#${item.number}`;
      const existing = itemIndex.get(key);
      const owner = person.login || person.name;
      if (existing) {
        if (owner && !existing.owners.includes(owner)) existing.owners.push(owner);
        existing.score = Math.max(existing.score, Number(item.score || 0));
        continue;
      }
      itemIndex.set(key, {
        key,
        repository: item.repository,
        number: item.number,
        title: item.title,
        url: item.url || `https://github.com/${item.repository}/issues/${item.number}`,
        level: item.level,
        age: Number(item.age || 0),
        score: Number(item.score || 0),
        owners: owner ? [owner] : [],
        bots: (item.interaction?.botActors || []).map((actor) => actor.login)
      });
    }
  }
  const matchedItems = [...itemIndex.values()]
    .filter((item) => matches([
      item.repository, item.number, item.title, ...item.owners, ...item.bots
    ], tokens))
    .sort((left, right) => rank(`${left.repository}#${left.number}`, query) - rank(`${right.repository}#${right.number}`, query)
      || right.score - left.score || right.age - left.age);

  return {
    people: matchedPeople.slice(0, peopleLimit),
    repositories: matchedRepositories.slice(0, repositoryLimit),
    items: matchedItems.slice(0, itemLimit),
    total: matchedPeople.length + matchedRepositories.length + matchedItems.length
  };
}
