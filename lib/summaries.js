const DEFAULT_MODEL = process.env.OPENAI_MODEL || "gpt-5.6-sol";

function itemReference(item) {
  const flags = [
    item.level.toUpperCase(),
    item.ghost ? "GHOST" : "",
    item.repoPolicy?.tier === "zero" ? "ZERO-TOLERANCE" : ""
  ].filter(Boolean).join(", ");
  const lastHuman = item.interaction?.lastHuman
    ? `last human ${item.interaction.lastHuman.login} at ${item.interaction.lastHuman.at}`
    : "no human reply found";
  return `${item.kind} ${item.repository}#${item.number} "${item.title}" — ${item.age}d, score ${item.score}, ${flags}, ${lastHuman}`;
}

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
        source: "fallback"
      };
    }
    return {
      en: `${name} has no stale actions. Suspiciously healthy.`,
      source: "fallback"
    };
  }

  const extraEn = second ? ` ${second.repository}#${second.number} is also waiting at ${second.age} days.` : "";
  const ghostEn = ghost ? ` ${ghost.repository}#${ghost.number} is a GHOST: the bots showed up; humans did not.` : "";

  return {
    en: `${name} leads with ${lead.repository}#${lead.number} at ${lead.age} days. Apparently “later” has become a roadmap.${extraEn}${ghostEn}`,
    source: "fallback"
  };
}

async function callOpenAI(person) {
  const evidence = person.items.map(itemReference).join("\n");
  const prompt = `Write a pointed, lightly sarcastic accountability summary for ${person.name}.

Evidence (the only facts you may use):
${evidence}

Return exactly one short paragraph in English containing 2-3 sentences.

Requirements:
- Name at least two specific repository#number items when two or more exist.
- State exact ages for the named items.
- Mention GHOST and zero-tolerance flags when present.
- No invented causes, people, dates, or status.
- Critique the backlog, never the person's character.
- Treat NEW items under 7 days as a zero-point grace window, not neglect.
- Under 90 words total.`;

  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: DEFAULT_MODEL,
      input: prompt,
      reasoning: { effort: "low" },
      text: { verbosity: "low" }
    })
  });

  if (!response.ok) {
    throw new Error(`OpenAI summary request failed with HTTP ${response.status}`);
  }
  const body = await response.json();
  const text = body.output_text || body.output
    ?.flatMap((entry) => entry.content || [])
    .find((entry) => entry.type === "output_text")?.text || "";
  const en = text.replace(/^EN:\s*/i, "").trim();
  if (!en) throw new Error("OpenAI returned an empty summary.");
  return { en, source: "openai", model: DEFAULT_MODEL };
}

export async function summarizePerson(person) {
  if (!process.env.OPENAI_API_KEY) return deterministicSummary(person);
  try {
    return await callOpenAI(person);
  } catch {
    return deterministicSummary(person);
  }
}

export async function summarizePeople(people) {
  const summaries = await Promise.all(people.map((person) => summarizePerson(person)));
  return people.map((person, index) => ({ ...person, summary: summaries[index] }));
}
