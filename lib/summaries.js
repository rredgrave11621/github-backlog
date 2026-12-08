export function deterministicSummary(person) {
  const newItems = person.items.filter((item) => item.level === "new");
  const ordered = person.items.filter((item) => item.level !== "new").sort((a, b) => b.score - a.score);
  const lead = ordered[0];
  const second = ordered[1];
  const ghost = ordered.find((item) => item.ghost);
  const name = person.name;

  if (!lead) {
    if (newItems.length) {
      const first = newItems[0];
      return {
        en: `${name} has ${newItems.length} new action${newItems.length === 1 ? "" : "s"} in the 7-day grace window, including ${first.repository}#${first.number}. Fresh, visible, and not neglect—yet.`,
        source: "deterministic"
      };
    }
    return {
      en: `${name} has no stale actions. Suspiciously healthy.`,
      source: "deterministic"
    };
  }

  const extraEn = second ? ` ${second.repository}#${second.number} is also waiting at ${second.age} days.` : "";
  const ghostEn = ghost ? ` ${ghost.repository}#${ghost.number} is a GHOST: the bots showed up; humans did not.` : "";

  return {
    en: `${name} leads with ${lead.repository}#${lead.number} at ${lead.age} days. Apparently “later” has become a roadmap.${extraEn}${ghostEn}`,
    source: "deterministic"
  };
}

export function summarizePeople(people) {
  return people.map((person) => ({ ...person, summary: deterministicSummary(person) }));
}
