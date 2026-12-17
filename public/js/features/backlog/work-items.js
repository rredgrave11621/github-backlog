import { escapeHtml } from "../../core/dom.js";
import { relativeTime } from "../../core/dates.js";

export function initials(name) {
  return name.replace("@", "").split(/\s|-/).filter(Boolean).slice(0,2).map((word) => word[0]).join("").toUpperCase();
}

export function avatar(person) {
  if (person.avatarUrl) return `<img class="avatar" src="${escapeHtml(person.avatarUrl)}" alt="" loading="lazy">`;
  const type = person.id === "unassigned" ? " unassigned" : person.id.startsWith("team-") ? " team" : "";
  return `<span class="avatar${type}">${person.id === "unassigned" ? "?" : escapeHtml(initials(person.name))}</span>`;
}

export function botTouches(item) {
  return ["pull_request", "review"].includes(item.kind) ? Number(item.interaction?.botTouches || 0) : 0;
}

function botDisplayName(login) {
  const normalized = String(login || "").toLowerCase();
  if (normalized.includes("coderabbit")) return "CodeRabbit";
  if (normalized.includes("qodo")) return "Qodo";
  return String(login || "bot").replace(/\[bot\]$/i, "");
}

function botEvidence(item) {
  const touches = botTouches(item);
  if (!touches) return "";
  const actors = item.interaction?.botActors || [];
  const actorText = actors.length
    ? actors.map((actor) => `${botDisplayName(actor.login)} ×${actor.count}`).join(" · ")
    : `${botDisplayName(item.interaction?.lastTargetBot?.login)} ×${touches}`;
  const last = item.interaction?.lastTargetBot;
  const lastText = last?.at ? ` · last ${String(last.kind || "comment").replace("_", " ")} ${relativeTime(last.at)}` : "";
  return `<span class="bot-evidence">${escapeHtml(actorText + lastText)}</span>`;
}

export function severityBadge(level) {
  const label = { new: "NEW · GRACE", warn: "WARN", crit: "CRIT", nuke: "NUKE" }[level] || String(level || "").toUpperCase();
  return `<span class="flag severity ${escapeHtml(level)}">${escapeHtml(label)}</span>`;
}

const workKindLabels = {
  issue: "ISSUE",
  pull_request: "PR",
  review: "REVIEW"
};

const bucketInfo = {
  issue: "Assigned issues",
  pull_request: "Authored PRs",
  review: "Review requests"
};

const memberUrgencyGroups = [
  { level: "nuke", title: "Completely forgotten", age: "90+ days", description: "Highest urgency", defaultOpen: true },
  { level: "crit", title: "Stale", age: "30–89 days or policy-raised", description: "Priority attention", defaultOpen: true },
  { level: "warn", title: "Needs attention", age: "7–29 days", description: "Approaching stale", defaultOpen: false },
  { level: "new", title: "New", age: "0–6 days", description: "Grace period", defaultOpen: false }
];

export function createWorkItemWidgets(state) {
  function escalationEvidence(item) {
    const warnAt = state.policy.severity.warn.minimumAgeDays;
    const critAt = state.policy.severity.crit.minimumAgeDays;
    const nukeAt = state.policy.severity.nuke.minimumAgeDays;
    if (item.level === "new") {
      const target = item.repoPolicy?.tier === "zero" ? "CRIT" : "WARN";
      return `next ${target} in ${Math.max(0, warnAt - item.age)}d`;
    }
    if (item.level === "warn") return `next CRIT in ${Math.max(0, critAt - item.age)}d`;
    if (item.level === "crit") return `next NUKE in ${Math.max(0, nukeAt - item.age)}d`;
    return "maximum severity reached";
  }

  function workItem(item, { showKind = false } = {}) {
    const flags = [
      showKind ? `<span class="flag work-kind">${workKindLabels[item.kind] || "ACTION"}</span>` : "",
      severityBadge(item.level),
      item.ghost ? `<span class="flag ghost">GHOST</span>` : "",
      botTouches(item) ? `<span class="flag bot">BOT ×${botTouches(item)}</span>` : "",
      item.repoPolicy?.tier === "zero" ? `<span class="flag itim">ITIM · ZERO</span>` : "",
      item.repoPolicy?.tier === "lenient" ? `<span class="flag">LENIENT ×.5</span>` : ""
    ].join("");
    const base = state.policy.severity[item.level]?.points || 0;
    const factors = [
      `${base} base`,
      item.ghost ? `× ${state.policy.ghost.multiplier} GHOST` : "",
      item.repoPolicy?.tier === "zero" ? `× ${item.repoPolicy.multiplier} ZERO` : "",
      item.repoPolicy?.tier === "lenient" ? `× ${item.repoPolicy.multiplier} LENIENT` : ""
    ].filter(Boolean);
    const formula = item.level === "new"
      ? `Grace window · ${String(item.ageBasis || "created").replaceAll("_", " ")} · 0 points · ${escalationEvidence(item)}`
      : `${factors.join(" ")} = ${item.score} · ${escalationEvidence(item)}`;
    return `<a class="work-item ${item.level}" href="${escapeHtml(item.url)}" target="_blank" rel="noreferrer">
      <span class="work-ref">${escapeHtml(item.repository)}#${item.number}</span>
      <b class="age-badge ${item.level}">${item.age}d</b>
      <span class="work-title">${escapeHtml(item.title)}</span>
      <span class="work-flags">${flags}<i class="item-score">${item.score ? `+${item.score}` : "0"} pts</i></span>
      ${botEvidence(item)}
      <span class="score-formula">${escapeHtml(formula)}</span>
    </a>`;
  }

  function memberUrgencyMarkup(items) {
    return memberUrgencyGroups.map((group) => {
      const matching = items
        .filter((item) => item.level === group.level)
        .sort((left, right) => right.score - left.score || right.age - left.age || String(left.repository).localeCompare(String(right.repository)) || left.number - right.number);
      const points = matching.reduce((sum, item) => sum + Number(item.score || 0), 0);
      const open = group.defaultOpen && matching.length;
      return `<details class="member-urgency-group ${group.level}" data-urgency-level="${group.level}" ${open ? "open" : ""}>
        <summary>
          <span class="member-urgency-title"><i aria-hidden="true"></i><span><strong>${group.title}</strong><small>${group.age} · ${group.description}</small></span></span>
          <span class="member-urgency-metrics"><b>${matching.length}</b><small>action${matching.length === 1 ? "" : "s"}</small><b>${points.toLocaleString()}</b><small>points</small><i aria-hidden="true">⌄</i></span>
        </summary>
        ${matching.length
          ? `<div class="member-urgency-items">${matching.map((item) => workItem(item, { showKind: true })).join("")}</div>`
          : `<div class="member-urgency-empty">No ${group.title.toLowerCase()} actions.</div>`}
      </details>`;
    }).join("");
  }

  function bucket(person, kind) {
    const items = person.items.filter((item) => item.kind === kind);
    if (!items.length) return `<div class="bucket empty"><span>Nothing stale. Miracles happen.</span></div>`;
    const expandKey = `${person.id}:${kind}`;
    const expanded = state.expandedBuckets.has(expandKey);
    const visible = expanded ? items : items.slice(0, 2);
    return `<div class="bucket"><span class="bucket-count">${bucketInfo[kind]} · ${items.length}</span>
      ${visible.map(workItem).join("")}
      ${items.length > 2 ? `<button class="more-items" data-expand-key="${escapeHtml(expandKey)}">${expanded ? "Collapse" : `Show ${items.length - 2} more`}</button>` : ""}
    </div>`;
  }

  return {
    memberUrgencyMarkup,
    bucket
  };
}
