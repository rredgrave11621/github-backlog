function workKey(item) {
  return `${item.repository}#${item.number}`;
}

function uniqueWorkItems(items) {
  return new Map(items.map((item) => [workKey(item), item]));
}

function isSyntheticPerson(person) {
  return person.id === "unassigned"
    || person.id === "unknown"
    || person.id === "unowned-pr"
    || person.id.startsWith("team-");
}

export function computeSummary(people) {
  const actions = people.flatMap((person) => person.items);
  const workItems = [...uniqueWorkItems(actions).values()];
  const countActions = (predicate) => actions.filter(predicate).length;
  const countWork = (predicate) => workItems.filter(predicate).length;

  return {
    totalActions: actions.length,
    uniqueWorkItems: workItems.length,
    neglectScore: actions.reduce((sum, item) => sum + item.score, 0),
    ghosts: countWork((item) => item.ghost),
    ghostActions: countActions((item) => item.ghost),
    botTouchedWorkItems: countWork((item) => Number(item.interaction?.botTouches || 0) > 0),
    botTouchedActions: countActions((item) => Number(item.interaction?.botTouches || 0) > 0),
    botTouches: workItems.reduce((sum, item) => sum + Number(item.interaction?.botTouches || 0), 0),
    new: countWork((item) => item.level === "new"),
    newActions: countActions((item) => item.level === "new"),
    nuke: countWork((item) => item.level === "nuke"),
    nukeActions: countActions((item) => item.level === "nuke"),
    critical: countWork((item) => item.level === "crit"),
    criticalActions: countActions((item) => item.level === "crit"),
    zeroTolerance: countWork((item) => item.repoPolicy?.tier === "zero"),
    zeroToleranceActions: countActions((item) => item.repoPolicy?.tier === "zero"),
    unowned: people.find((person) => person.id === "unassigned")?.items.length || 0,
    peopleWithBacklog: people.filter((person) => !isSyntheticPerson(person) && person.items.length).length,
    sharedQueueActions: people
      .filter(isSyntheticPerson)
      .reduce((sum, person) => sum + person.items.length, 0)
  };
}

export function auditReport(snapshot) {
  const actions = snapshot.people.flatMap((person) =>
    person.items.map((item) => ({ ...item, ownerId: person.id, ownerName: person.name }))
  );
  const groups = new Map();
  for (const action of actions) {
    const key = workKey(action);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(action);
  }

  const ghostItems = [...groups.entries()]
    .filter(([, copies]) => copies[0].ghost)
    .map(([key, copies]) => ({
      key,
      actions: copies.length,
      age: copies[0].age,
      botTouches: copies[0].interaction?.botTouches || 0,
      humanReplies: copies[0].interaction?.humanReplies || 0
    }));
  const invalidGhosts = ghostItems.filter((item) => item.botTouches < 1 || item.humanReplies > 0);
  const botQueues = snapshot.people.filter((person) =>
    /coderabbit|qodo|\[bot\]/i.test(`${person.id} ${person.login || ""}`)
  );

  const warnings = [];
  if (invalidGhosts.length) warnings.push(`${invalidGhosts.length} GHOST items do not satisfy the bot-only interaction rule.`);
  if (botQueues.length) warnings.push(`${botQueues.length} bot identities were incorrectly assigned an accountability queue.`);
  if (ghostItems.length / Math.max(groups.size, 1) >= 0.3) {
    warnings.push("More than 30% of stale work is GHOST; sample-check bot interaction coverage before operational use.");
  }

  return {
    uniqueWorkItems: groups.size,
    duplicateActionWorkItems: [...groups.values()].filter((copies) => copies.length > 1).length,
    ghostItems: ghostItems.length,
    ghostActions: ghostItems.reduce((sum, item) => sum + item.actions, 0),
    invalidGhosts: invalidGhosts.length,
    botQueues: botQueues.length,
    unknownAuthorActions: snapshot.people.find((person) => person.id === "unknown" || person.id === "unowned-pr")?.items.length || 0,
    teamReviewActions: snapshot.people
      .filter((person) => person.id.startsWith("team-"))
      .reduce((sum, person) => sum + person.items.length, 0),
    unassignedIssueActions: snapshot.people.find((person) => person.id === "unassigned")?.items.length || 0,
    warnings
  };
}

function severityRank(level) {
  return { new: 0, warn: 1, crit: 2, nuke: 3 }[level] ?? 0;
}

export function compareSnapshots(current, previous) {
  if (!previous) {
    return {
      status: "baseline",
      previousGeneratedAt: null,
      scoreDelta: null,
      scoreDeltaPercent: null,
      newWorkItems: 0,
      resolvedWorkItems: 0,
      escalatedWorkItems: 0,
      newGhostItems: 0
    };
  }

  const currentActions = current.people.flatMap((person) => person.items);
  const previousActions = previous.people.flatMap((person) => person.items);
  const currentWork = uniqueWorkItems(currentActions);
  const previousWork = uniqueWorkItems(previousActions);
  const currentScore = computeSummary(current.people).neglectScore;
  const previousScore = computeSummary(previous.people).neglectScore;
  const newKeys = [...currentWork.keys()].filter((key) => !previousWork.has(key));
  const resolvedKeys = [...previousWork.keys()].filter((key) => !currentWork.has(key));
  const sharedKeys = [...currentWork.keys()].filter((key) => previousWork.has(key));

  return {
    status: "compared",
    previousGeneratedAt: previous.generatedAt,
    scoreDelta: currentScore - previousScore,
    scoreDeltaPercent: previousScore === 0 ? null : Math.round(((currentScore - previousScore) / previousScore) * 1000) / 10,
    newWorkItems: newKeys.length,
    resolvedWorkItems: resolvedKeys.length,
    escalatedWorkItems: sharedKeys.filter((key) =>
      severityRank(currentWork.get(key).level) > severityRank(previousWork.get(key).level)
    ).length,
    newGhostItems: newKeys.filter((key) => currentWork.get(key).ghost).length
  };
}
