import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const CHAT_HOST = "chat.googleapis.com";
const CHAT_PATH = /^\/v1\/spaces\/[^/]+\/messages$/;
const CHAT_USER_ID = /^\d{6,64}$/;

export function googleChatWebhookPath(env = process.env) {
  if (env.GOOGLE_CHAT_WEBHOOK_FILE) return resolve(env.GOOGLE_CHAT_WEBHOOK_FILE);
  return resolve(env.DATA_DIR || "data", "google-chat-webhook");
}

export function normalizeGoogleChatWebhook(value) {
  let url;
  try {
    url = new URL(String(value || "").trim());
  } catch {
    throw new Error("Enter a valid Google Chat incoming webhook URL.");
  }
  if (url.protocol !== "https:" || url.hostname !== CHAT_HOST || !CHAT_PATH.test(url.pathname)) {
    throw new Error("Use a Google Chat webhook from chat.googleapis.com/v1/spaces/.../messages.");
  }
  const key = url.searchParams.get("key");
  const token = url.searchParams.get("token");
  if (!key || !token) throw new Error("The Google Chat webhook URL must contain its key and token.");
  const normalized = new URL(`https://${CHAT_HOST}${url.pathname}`);
  normalized.searchParams.set("key", key);
  normalized.searchParams.set("token", token);
  return normalized.toString();
}

export function normalizeChatUserId(value) {
  const id = String(value || "").trim().replace(/^users\//, "");
  if (!CHAT_USER_ID.test(id)) throw new Error("Google Chat user IDs must contain 6–64 digits.");
  return id;
}

export async function readStoredGoogleChatWebhook(path = googleChatWebhookPath()) {
  try {
    return normalizeGoogleChatWebhook(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function storedGoogleChatWebhookStatus(path = googleChatWebhookPath()) {
  try {
    const details = await stat(path);
    const webhook = await readStoredGoogleChatWebhook(path);
    return { configured: Boolean(webhook), updatedAt: details.mtime.toISOString() };
  } catch (error) {
    if (error.code === "ENOENT") return { configured: false, updatedAt: null };
    throw error;
  }
}

export async function saveStoredGoogleChatWebhook(value, path = googleChatWebhookPath()) {
  const webhook = normalizeGoogleChatWebhook(value);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${webhook}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  await rename(temporary, path);
  return { configured: true, updatedAt: (await stat(path)).mtime.toISOString() };
}

export async function removeStoredGoogleChatWebhook(path = googleChatWebhookPath()) {
  try {
    await unlink(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function chatSafe(value) {
  return String(value ?? "").replace(/[<>]/g, "").replace(/\s+/g, " ").trim();
}

function levelCounts(items) {
  const count = (level) => items.filter((item) => item.level === level).length;
  return { nuke: count("nuke"), crit: count("crit"), warn: count("warn"), new: count("new") };
}

function chatTimestamp(value, timezone) {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "snapshot time unavailable";
  const selectedTimezone = String(timezone || "Asia/Ho_Chi_Minh");
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
      timeZone: selectedTimezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23"
    }).formatToParts(parsed).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${selectedTimezone}`;
  } catch {
    return `${parsed.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  }
}

function clickableDashboardUrl(value) {
  try {
    const url = new URL(String(value || "").trim());
    if (!["http:", "https:"].includes(url.protocol)) return "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return "";
  }
}

export function buildGoogleChatRootMessage(backlog, testHealth = null, {
  includesPersonReplies = true,
  dashboardUrl = "",
  timezone = "Asia/Ho_Chi_Minh"
} = {}) {
  const summary = backlog.summary || {};
  const health = testHealth?.summary;
  const total = Number(summary.totalActions || 0);
  const nuke = Number(summary.nukeActions ?? summary.nuke ?? 0);
  const critical = Number(summary.criticalActions ?? summary.critical ?? 0);
  const fresh = Number(summary.newActions ?? summary.new ?? 0);
  const warning = Math.max(0, total - nuke - critical - fresh);
  const lines = [
    `📊 *Backlog Atlas · Overall report*`,
    `🏢 *${chatSafe(backlog.org)}*  ·  🕒 ${chatTimestamp(backlog.generatedAt, timezone)}`,
    "",
    `🚦 *Backlog health*`,
    `📌 Open actions: *${total}*  ·  🎯 Neglect score: *${Number(summary.neglectScore || 0)} pts*`,
    `🚨 NUKE *${nuke}*  ·  🔴 CRIT *${critical}*  ·  🟡 WARN *${warning}*  ·  🟢 NEW *${fresh}*`,
    `👻 GHOST actions: *${Number(summary.ghostActions ?? summary.ghosts ?? 0)}*`
  ];
  if (health) {
    lines.push(
      "",
      "🧪 *Repository test health*",
      `✅ Runs in CI: *${Number(health.runsInCi || 0)}*`,
      `🟠 Tests present, not running: *${Number(health.presentButNotRunning || 0)}*`,
      `⚫ No tests: *${Number(health.noTests || 0)}*`
    );
  }
  lines.push("", includesPersonReplies ? "📍 Per-person actions follow in this thread." : "📍 Overall summary only · open Backlog Atlas for per-person details.");
  const dashboard = clickableDashboardUrl(dashboardUrl);
  if (dashboard) lines.push(`🔗 <${dashboard}|Open Backlog Atlas dashboard>`);
  return lines.join("\n");
}

const leaderboardRoasts = [
  "Top spot secured; apparently the backlog needed a permanent landlord.",
  "Silver medal—still far too shiny for unfinished work.",
  "Bronze: a podium finish nobody should frame on the wall."
];

function leaderboardPerson(person) {
  const id = String(person?.id || "");
  const login = String(person?.login || id);
  return person?.items?.length
    && Number(person.neglectScore || 0) > 0
    && !["unassigned", "unknown", "unowned-pr"].includes(id)
    && !id.startsWith("team-")
    && !/coderabbit|qodo|\[bot\]/i.test(`${id} ${login}`);
}

function severityEmoji(level) {
  return { nuke: "🚨", crit: "🔴", warn: "🟡", new: "🟢" }[level] || "📌";
}

function boundedTitle(value, maximum = 110) {
  const title = chatSafe(value);
  return title.length > maximum ? `${title.slice(0, maximum - 1)}…` : title;
}

export function buildGoogleChatLeaderboardMessage(backlog, { maximumPeople = 3 } = {}) {
  const medals = ["🥇", "🥈", "🥉"];
  const people = (backlog.people || [])
    .filter(leaderboardPerson)
    .sort((a, b) => Number(b.neglectScore || 0) - Number(a.neglectScore || 0)
      || Math.max(...b.items.map((item) => Number(item.age || 0))) - Math.max(...a.items.map((item) => Number(item.age || 0)))
      || String(a.login || a.id).localeCompare(String(b.login || b.id)))
    .slice(0, Math.min(3, Math.max(1, Number(maximumPeople) || 3)));
  const lines = [
    "🏆 *Neglect leaderboard · Top 3*",
    "A tiny podium for work that has waited far too patiently."
  ];
  if (!people.length) {
    lines.push("", "✨ No scored human backlog today. The podium may remain peacefully empty.");
    return lines.join("\n");
  }
  people.forEach((person, index) => {
    const items = [...person.items].sort((a, b) => Number(b.score || 0) - Number(a.score || 0) || Number(b.age || 0) - Number(a.age || 0));
    const worst = items[0];
    const login = chatSafe(person.login || person.id);
    const name = chatSafe(person.name || login);
    const reference = `${chatSafe(worst.repository)}#${Number(worst.number || 0)}`;
    const itemUrl = clickableDashboardUrl(worst.url);
    const linkedReference = itemUrl ? `<${itemUrl}|${reference}>` : reference;
    const flags = [String(worst.level || "warn").toUpperCase(), worst.ghost ? "GHOST" : ""].filter(Boolean).join(" · ");
    const roast = leaderboardRoasts[index];
    lines.push(
      "",
      `${medals[index]} *${name}* (@${login}) · *${Number(person.neglectScore || 0)} pts* · ${items.length} action${items.length === 1 ? "" : "s"}`,
      `${severityEmoji(worst.level)} *${flags}* · ${linkedReference} · ${Number(worst.age || 0)}d`,
      `↳ ${boundedTitle(worst.title)}`,
      roast
    );
  });
  lines.push("", "📏 Scores are deterministic. The roast is decorative; the backlog is unfortunately real.");
  return lines.join("\n");
}

export function buildGoogleChatPersonMessage(person, chatUserId, { dashboardUrl = "", maximumItems = 6 } = {}) {
  const items = [...(person.items || [])].sort((a, b) => b.score - a.score || b.age - a.age);
  const counts = levelCounts(items);
  const lines = [
    `<users/${normalizeChatUserId(chatUserId)}> · *${Number(person.neglectScore || 0)} points*`,
    `NUKE ${counts.nuke} · CRIT ${counts.crit} · WARN ${counts.warn} · NEW ${counts.new}`
  ];
  for (const item of items.slice(0, maximumItems)) {
    const flags = [String(item.level || "warn").toUpperCase(), item.ghost ? "GHOST" : ""].filter(Boolean).join(" · ");
    const ref = `${chatSafe(item.repository)}#${Number(item.number || 0)}`;
    lines.push(`• *${flags}* · ${ref} · ${Number(item.age || 0)}d · +${Number(item.score || 0)} pts`, chatSafe(item.title), item.url || "");
  }
  if (items.length > maximumItems) lines.push(`…and ${items.length - maximumItems} more action${items.length - maximumItems === 1 ? "" : "s"}.`);
  if (dashboardUrl) lines.push("", `Dashboard: ${dashboardUrl.replace(/\/$/, "")}/?person=${encodeURIComponent(person.login || person.id)}`);
  return lines.join("\n");
}

export function buildGoogleChatPriorityReminder({ person, item }, {
  chatUserId = "", dashboardUrl = "", acknowledgementUrl = ""
} = {}) {
  const login = chatSafe(person.login || person.id);
  const owner = chatUserId ? `<users/${normalizeChatUserId(chatUserId)}>` : `@${login}`;
  const reference = `${chatSafe(item.repository)}#${Number(item.number || 0)}`;
  const linkedReference = clickableDashboardUrl(item.url) ? `<${item.url}|${reference}>` : reference;
  const severity = String(item.level || "crit").toUpperCase();
  const lines = [
    `${severityEmoji(item.level)} *Priority backlog reminder · ${severity}*`,
    `${owner} · ${linkedReference} · *${Number(item.age || 0)} days* · +${Number(item.score || 0)} pts`,
    `↳ ${boundedTitle(item.title)}`,
    "",
    severity === "NUKE"
      ? "This item is old enough to have institutional memory. A response would be a charming plot twist."
      : "This one is approaching archaeology. Please move it before it earns a museum label."
  ];
  const acknowledgement = clickableDashboardUrl(acknowledgementUrl);
  if (acknowledgement) lines.push("", `🔕 <${acknowledgement}|Acknowledge for 24h>`);
  const dashboard = clickableDashboardUrl(dashboardUrl);
  if (dashboard) lines.push("", `🔗 <${dashboard}/?person=${encodeURIComponent(person.login || person.id)}|Open this person's backlog>`);
  return lines.join("\n");
}

export function buildGoogleChatAcknowledgementCard(value) {
  const url = clickableDashboardUrl(value);
  if (!url || new URL(url).protocol !== "https:") return [];
  return [{
    cardId: "backlog-reminder-acknowledgement",
    card: {
      sections: [{
        widgets: [{
          buttonList: {
            buttons: [{
              text: "Acknowledge for 24h",
              onClick: { openLink: { url } }
            }]
          }
        }]
      }]
    }
  }];
}

export function buildGoogleChatAcknowledgementConfirmation(item, acknowledgement, {
  chatUserId = "", timezone = "Asia/Ho_Chi_Minh"
} = {}) {
  const login = chatSafe(item.githubLogin);
  const owner = chatUserId ? `<users/${normalizeChatUserId(chatUserId)}>` : `@${login}`;
  const severity = item.severity ? ` · ${chatSafe(item.severity).toUpperCase()}` : "";
  return [
    "✅ *Reminder acknowledged for 24h*",
    `${owner} · ${chatSafe(item.repository)}#${Number(item.number || 0)}${severity}`,
    `🔕 Paused until *${chatTimestamp(acknowledgement.snoozedUntil, timezone)}*.`,
    "If the action is still unresolved then, reminders resume automatically."
  ].join("\n");
}

export function buildGoogleChatAcknowledgementExpired({ person, item }, acknowledgement, {
  chatUserId = "", timezone = "Asia/Ho_Chi_Minh"
} = {}) {
  const login = chatSafe(person.login || person.id);
  const owner = chatUserId ? `<users/${normalizeChatUserId(chatUserId)}>` : `@${login}`;
  const reference = `${chatSafe(item.repository)}#${Number(item.number || 0)}`;
  const linkedReference = clickableDashboardUrl(item.url) ? `<${item.url}|${reference}>` : reference;
  return [
    `⏰ *Acknowledgement expired · ${String(item.level || "crit").toUpperCase()} still unresolved*`,
    `${owner} · ${linkedReference} · *${Number(item.age || 0)} days* · +${Number(item.score || 0)} pts`,
    `The 24-hour pause ended at *${chatTimestamp(acknowledgement.snoozedUntil, timezone)}*.`,
    "🔔 Priority reminders are active again."
  ].join("\n");
}

export function buildGoogleChatWarnDigest(backlog, candidates, {
  recipients = [], dashboardUrl = "", totalCount = candidates.length
} = {}) {
  const mapped = new Map(recipients.filter((entry) => entry.enabled && entry.chatUserId)
    .map((entry) => [String(entry.githubLogin).toLowerCase(), entry.chatUserId]));
  const lines = [
    `🟡 *WARN backlog digest · ${chatSafe(backlog.org)}*`,
    `*${totalCount}* stale action${totalCount === 1 ? "" : "s"} need attention before they graduate to CRIT.${totalCount > candidates.length ? ` Showing top ${candidates.length}.` : ""}`
  ];
  for (const { person, item } of candidates) {
    const login = String(person.login || person.id);
    const chatUserId = mapped.get(login.toLowerCase());
    const owner = chatUserId ? `<users/${normalizeChatUserId(chatUserId)}>` : `@${chatSafe(login)}`;
    const reference = `${chatSafe(item.repository)}#${Number(item.number || 0)}`;
    const linkedReference = clickableDashboardUrl(item.url) ? `<${item.url}|${reference}>` : reference;
    lines.push(`• ${owner} · ${linkedReference} · *${Number(item.age || 0)}d* · +${Number(item.score || 0)} pts`, `  ↳ ${boundedTitle(item.title, 90)}`);
  }
  const dashboard = clickableDashboardUrl(dashboardUrl);
  if (dashboard) lines.push("", `🔗 <${dashboard}|Open WARN backlog>`);
  return lines.join("\n");
}

const sleep = (milliseconds) => new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds));
let googleChatPostQueue = Promise.resolve();
let nextGoogleChatPostAt = 0;

function retryDelay(response, attempt) {
  const retryAfter = response?.headers?.get?.("retry-after");
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(30_000, Math.max(1_000, seconds * 1000));
  return Math.min(30_000, 1000 * (2 ** attempt));
}

async function postGoogleChatMessageNow({ webhook, text, cardsV2, threadKey, reply, fetchImpl, timeoutMs, maximumAttempts, delayImpl }) {
  const url = new URL(normalizeGoogleChatWebhook(webhook));
  if (reply) url.searchParams.set("messageReplyOption", "REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD");
  let lastError;
  for (let attempt = 0; attempt < maximumAttempts; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=UTF-8" },
        body: JSON.stringify({
          text,
          ...(cardsV2?.length ? { cardsV2 } : {}),
          ...(threadKey ? { thread: { threadKey } } : {})
        }),
        signal: controller.signal
      });
      const body = await response.text();
      if (response.ok) {
        try {
          return body ? JSON.parse(body) : {};
        } catch {
          throw new Error("Google Chat returned an invalid response.");
        }
      }
      lastError = new Error(`Google Chat returned HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ""}`);
      if (response.status !== 429 && response.status < 500) {
        lastError.retryable = false;
        throw lastError;
      }
      if (attempt + 1 < maximumAttempts) await delayImpl(retryDelay(response, attempt));
    } catch (error) {
      lastError = error;
      if (attempt + 1 >= maximumAttempts || error.retryable === false || /invalid response/i.test(error.message)) throw error;
      await delayImpl(retryDelay(null, attempt));
    } finally {
      clearTimeout(timeout);
    }
  }
  throw lastError || new Error("Google Chat delivery failed.");
}

export function postGoogleChatMessage({
  webhook,
  text,
  cardsV2 = [],
  threadKey,
  reply = false,
  fetchImpl = fetch,
  timeoutMs = 15_000,
  maximumAttempts = 4,
  minimumIntervalMs = 1100,
  delayImpl = sleep
}) {
  const operation = googleChatPostQueue.then(async () => {
    const wait = Math.max(0, nextGoogleChatPostAt - Date.now());
    if (wait) await delayImpl(wait);
    try {
      return await postGoogleChatMessageNow({ webhook, text, cardsV2, threadKey, reply, fetchImpl, timeoutMs, maximumAttempts, delayImpl });
    } finally {
      nextGoogleChatPostAt = Date.now() + Math.max(0, minimumIntervalMs);
    }
  });
  googleChatPostQueue = operation.catch(() => {});
  return operation;
}
