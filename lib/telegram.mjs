import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const BOT_TOKEN = /^\d{5,20}:[A-Za-z0-9_-]{20,120}$/;
const CHAT_ID = /^(?:-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/;
const TELEGRAM_USERNAME = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;
const TELEGRAM_HOST = "api.telegram.org";
const sleep = (milliseconds) => new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds));
let telegramSendQueue = Promise.resolve();
let nextTelegramSendAt = 0;

export function telegramConfigPath(env = process.env) {
  if (env.TELEGRAM_CONFIG_FILE) return resolve(env.TELEGRAM_CONFIG_FILE);
  return resolve(env.DATA_DIR || "data", "telegram.json");
}

export function normalizeTelegramConfig(value) {
  const botToken = String(value?.botToken || "").trim();
  const chatId = String(value?.chatId || "").trim();
  if (!BOT_TOKEN.test(botToken)) throw new Error("Enter a valid Telegram bot token from @BotFather.");
  if (!CHAT_ID.test(chatId)) throw new Error("Enter a numeric Telegram chat ID or a public @channel username.");
  return {
    botToken,
    chatId,
    botUsername: String(value?.botUsername || "").replace(/^@/, "").trim().slice(0, 64) || null,
    chatTitle: String(value?.chatTitle || "").trim().slice(0, 160) || null
  };
}

export function normalizeTelegramUsername(value) {
  const username = String(value || "").trim().replace(/^@/, "");
  if (!username) return null;
  if (!TELEGRAM_USERNAME.test(username)) {
    throw new Error("Telegram usernames must contain 5–32 letters, numbers, or underscores and start with a letter.");
  }
  return username;
}

export async function readStoredTelegramConfig(path = telegramConfigPath()) {
  try {
    return normalizeTelegramConfig(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function publicTelegramStatus(config, updatedAt) {
  return {
    configured: Boolean(config),
    chatId: config?.chatId || null,
    botUsername: config?.botUsername || null,
    chatTitle: config?.chatTitle || null,
    updatedAt
  };
}

export async function storedTelegramStatus(path = telegramConfigPath()) {
  try {
    const details = await stat(path);
    return publicTelegramStatus(await readStoredTelegramConfig(path), details.mtime.toISOString());
  } catch (error) {
    if (error.code === "ENOENT") return publicTelegramStatus(null, null);
    throw error;
  }
}

export async function saveStoredTelegramConfig(value, path = telegramConfigPath()) {
  const config = normalizeTelegramConfig(value);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(config)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  await rename(temporary, path);
  return publicTelegramStatus(config, (await stat(path)).mtime.toISOString());
}

export async function removeStoredTelegramConfig(path = telegramConfigPath()) {
  try {
    await unlink(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function retryMilliseconds(payload, attempt) {
  const seconds = Number(payload?.parameters?.retry_after);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(60_000, Math.max(1_000, seconds * 1000));
  return Math.min(30_000, 1000 * (2 ** attempt));
}

async function telegramRequest(value, method, body = {}, {
  fetchImpl = fetch,
  timeoutMs = 15_000,
  maximumAttempts = 4,
  delayImpl = sleep
} = {}) {
  const config = normalizeTelegramConfig(value);
  const url = new URL(`https://${TELEGRAM_HOST}/bot${config.botToken}/${method}`);
  let lastError;
  for (let attempt = 0; attempt < maximumAttempts; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=UTF-8" },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      let payload;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (response.ok && payload?.ok) return payload.result;
      const description = String(payload?.description || "request rejected").slice(0, 240);
      lastError = new Error(`Telegram ${method} failed: ${description}`);
      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable) throw Object.assign(lastError, { retryable: false });
      if (attempt + 1 < maximumAttempts) await delayImpl(retryMilliseconds(payload, attempt));
    } catch (error) {
      lastError = error;
      if (attempt + 1 >= maximumAttempts || error.retryable === false) throw error;
      await delayImpl(retryMilliseconds(null, attempt));
    } finally {
      clearTimeout(timeout);
    }
  }
  throw lastError || new Error(`Telegram ${method} failed.`);
}

export async function verifyTelegramConfig(value, options = {}) {
  const config = normalizeTelegramConfig(value);
  const bot = await telegramRequest(config, "getMe", {}, options);
  const chat = await telegramRequest(config, "getChat", { chat_id: config.chatId }, options);
  return {
    config: {
      ...config,
      botUsername: bot?.username || null,
      chatTitle: chat?.title || chat?.username || [chat?.first_name, chat?.last_name].filter(Boolean).join(" ") || null
    },
    bot: { id: bot?.id || null, username: bot?.username || null, name: bot?.first_name || null },
    chat: { id: chat?.id || config.chatId, title: chat?.title || chat?.username || null, type: chat?.type || null }
  };
}

export function sendTelegramMessage(value, text, {
  replyMarkup = null,
  fetchImpl = fetch,
  timeoutMs = 15_000,
  maximumAttempts = 4,
  minimumIntervalMs = 3200,
  delayImpl = sleep
} = {}) {
  const config = normalizeTelegramConfig(value);
  const message = String(text || "").trim();
  if (!message || message.length > 4096) throw new Error("Telegram messages must contain 1–4096 characters.");
  const operation = telegramSendQueue.then(async () => {
    const wait = Math.max(0, nextTelegramSendAt - Date.now());
    if (wait) await delayImpl(wait);
    try {
      return await telegramRequest(config, "sendMessage", {
        chat_id: config.chatId,
        text: message,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        ...(replyMarkup ? { reply_markup: replyMarkup } : {})
      }, { fetchImpl, timeoutMs, maximumAttempts, delayImpl });
    } finally {
      nextTelegramSendAt = Date.now() + Math.max(0, minimumIntervalMs);
    }
  });
  telegramSendQueue = operation.catch(() => {});
  return operation;
}

function html(value) {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function safeUrl(value) {
  try {
    const url = new URL(String(value || "").trim());
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : "";
  } catch {
    return "";
  }
}

function localTimestamp(value, timezone) {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "snapshot time unavailable";
  const zone = String(timezone || "Asia/Ho_Chi_Minh");
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(parsed).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${zone}`;
}

function humanPerson(person) {
  const id = String(person?.id || "");
  const login = String(person?.login || id);
  return person?.items?.length && Number(person.neglectScore || 0) > 0
    && !["unassigned", "unknown", "unowned-pr"].includes(id)
    && !id.startsWith("team-") && !/coderabbit|qodo|\[bot\]/i.test(`${id} ${login}`);
}

function dashboardKeyboard(dashboardUrl, label = "Open Backlog Atlas") {
  const url = safeUrl(dashboardUrl);
  return url ? { inline_keyboard: [[{ text: label, url }]] } : null;
}

function priorityKeyboard(personUrl, acknowledgementUrl) {
  const rows = [];
  const acknowledgement = safeUrl(acknowledgementUrl);
  const dashboard = safeUrl(personUrl);
  if (acknowledgement) rows.push([{ text: "Acknowledge for 24h", url: acknowledgement }]);
  if (dashboard) rows.push([{ text: "Open this person's backlog", url: dashboard }]);
  return rows.length ? { inline_keyboard: rows } : null;
}

function telegramMention(recipients, githubLogin) {
  const login = String(githubLogin || "").toLowerCase();
  const recipient = (recipients || []).find((entry) => entry.enabled !== false
    && String(entry.githubLogin || "").toLowerCase() === login);
  const username = normalizeTelegramUsername(recipient?.telegramUsername);
  return username ? `@${username}` : "";
}

export function buildTelegramOverallMessage(backlog, testHealth = null, {
  dashboardUrl = "", timezone = "Asia/Ho_Chi_Minh", recipients = []
} = {}) {
  const summary = backlog.summary || {};
  const total = Number(summary.totalActions || 0);
  const nuke = Number(summary.nukeActions ?? summary.nuke ?? 0);
  const crit = Number(summary.criticalActions ?? summary.critical ?? 0);
  const fresh = Number(summary.newActions ?? summary.new ?? 0);
  const warn = Math.max(0, total - nuke - crit - fresh);
  const lines = [
    "📊 <b>Backlog Atlas · Overall report</b>",
    `🏢 <b>${html(backlog.org)}</b> · 🕒 ${html(localTimestamp(backlog.generatedAt, timezone))}`,
    "",
    "🚦 <b>Backlog health</b>",
    `📌 Open actions: <b>${total}</b> · 🎯 Neglect score: <b>${Number(summary.neglectScore || 0)} pts</b>`,
    `🚨 NUKE <b>${nuke}</b> · 🔴 CRIT <b>${crit}</b> · 🟡 WARN <b>${warn}</b> · 🟢 NEW <b>${fresh}</b>`,
    `👻 GHOST actions: <b>${Number(summary.ghostActions ?? summary.ghosts ?? 0)}</b>`
  ];
  if (testHealth?.summary) lines.push(
    "", "🧪 <b>Repository test health</b>",
    `✅ Runs in CI: <b>${Number(testHealth.summary.runsInCi || 0)}</b>`,
    `🟠 Tests present, not running: <b>${Number(testHealth.summary.presentButNotRunning || 0)}</b>`,
    `⚫ No tests: <b>${Number(testHealth.summary.noTests || 0)}</b>`
  );
  const leaders = (backlog.people || []).filter(humanPerson)
    .sort((a, b) => Number(b.neglectScore || 0) - Number(a.neglectScore || 0))
    .slice(0, 3);
  lines.push("", "🏆 <b>Neglect leaderboard</b>");
  if (!leaders.length) lines.push("✨ No scored human backlog today.");
  leaders.forEach((person, index) => {
    const worst = [...person.items].sort((a, b) => Number(b.score || 0) - Number(a.score || 0) || Number(b.age || 0) - Number(a.age || 0))[0];
    const reference = `${worst.repository}#${Number(worst.number || 0)}`;
    const url = safeUrl(worst.url);
    const mention = telegramMention(recipients, person.login || person.id);
    lines.push(`${["🥇", "🥈", "🥉"][index]} <b>${html(person.name || person.login || person.id)}</b>${mention ? ` · ${html(mention)}` : ""} · ${Number(person.neglectScore || 0)} pts`,
      `   ${String(worst.level || "warn").toUpperCase()} · ${url ? `<a href="${html(url)}">${html(reference)}</a>` : html(reference)} · ${Number(worst.age || 0)}d`);
  });
  return { text: lines.join("\n"), replyMarkup: dashboardKeyboard(dashboardUrl) };
}

export function buildTelegramPriorityReminder({ person, item }, {
  dashboardUrl = "", telegramUsername = "", acknowledgementUrl = ""
} = {}) {
  const login = String(person.login || person.id);
  const mention = normalizeTelegramUsername(telegramUsername);
  const severity = String(item.level || "crit").toUpperCase();
  const reference = `${item.repository}#${Number(item.number || 0)}`;
  const itemUrl = safeUrl(item.url);
  const personUrl = safeUrl(dashboardUrl) ? `${safeUrl(dashboardUrl).replace(/\/$/, "")}/?person=${encodeURIComponent(login)}` : "";
  const lines = [
    `${item.level === "nuke" ? "🚨" : "🔴"} <b>Priority backlog reminder · ${html(severity)}</b>`,
    `Owner: ${mention ? `${html(`@${mention}`)} · ` : ""}<code>github:${html(login)}</code>`,
    `${itemUrl ? `<a href="${html(itemUrl)}">${html(reference)}</a>` : html(reference)} · <b>${Number(item.age || 0)} days</b> · +${Number(item.score || 0)} pts`,
    `↳ ${html(String(item.title || "").slice(0, 180))}`,
    "",
    severity === "NUKE"
      ? "This item is old enough to have institutional memory. A response would be a charming plot twist."
      : "This one is approaching archaeology. Please move it before it earns a museum label."
  ];
  return { text: lines.join("\n"), replyMarkup: priorityKeyboard(personUrl, acknowledgementUrl) };
}

export function buildTelegramAcknowledgementConfirmation(item, acknowledgement, {
  telegramUsername = "", timezone = "Asia/Ho_Chi_Minh"
} = {}) {
  const mention = normalizeTelegramUsername(telegramUsername);
  const owner = mention ? `@${mention}` : `github:${item.githubLogin}`;
  const severity = item.severity ? ` · ${String(item.severity).toUpperCase()}` : "";
  return {
    text: [
      "✅ <b>Reminder acknowledged for 24h</b>",
      `${html(owner)} · <code>${html(item.repository)}#${Number(item.number || 0)}</code>${html(severity)}`,
      `🔕 Paused until <b>${html(localTimestamp(acknowledgement.snoozedUntil, timezone))}</b>.`,
      "If the action is still unresolved then, reminders resume automatically."
    ].join("\n"),
    replyMarkup: null
  };
}

export function buildTelegramAcknowledgementExpired({ person, item }, acknowledgement, {
  telegramUsername = "", timezone = "Asia/Ho_Chi_Minh"
} = {}) {
  const login = String(person.login || person.id);
  const mention = normalizeTelegramUsername(telegramUsername);
  const owner = mention ? `@${mention}` : `github:${login}`;
  const reference = `${item.repository}#${Number(item.number || 0)}`;
  const itemUrl = safeUrl(item.url);
  return {
    text: [
      `⏰ <b>Acknowledgement expired · ${html(String(item.level || "crit").toUpperCase())} still unresolved</b>`,
      `${html(owner)} · ${itemUrl ? `<a href="${html(itemUrl)}">${html(reference)}</a>` : html(reference)} · <b>${Number(item.age || 0)} days</b> · +${Number(item.score || 0)} pts`,
      `The 24-hour pause ended at <b>${html(localTimestamp(acknowledgement.snoozedUntil, timezone))}</b>.`,
      "🔔 Priority reminders are active again."
    ].join("\n"),
    replyMarkup: null
  };
}

export function buildTelegramWarnDigest(backlog, candidates, {
  recipients = [], dashboardUrl = "", totalCount = candidates.length
} = {}) {
  const lines = [
    `🟡 <b>WARN backlog digest · ${html(backlog.org)}</b>`,
    `<b>${totalCount}</b> stale action${totalCount === 1 ? "" : "s"} need attention before they graduate to CRIT.${totalCount > candidates.length ? ` Showing top ${candidates.length}.` : ""}`
  ];
  for (const { person, item } of candidates) {
    const login = String(person.login || person.id);
    const mention = telegramMention(recipients, login);
    const owner = mention || `github:${login}`;
    const reference = `${item.repository}#${Number(item.number || 0)}`;
    const itemUrl = safeUrl(item.url);
    lines.push(`• ${html(owner)} · ${itemUrl ? `<a href="${html(itemUrl)}">${html(reference)}</a>` : html(reference)} · <b>${Number(item.age || 0)}d</b> · +${Number(item.score || 0)} pts`,
      `  ↳ ${html(String(item.title || "").slice(0, 90))}`);
  }
  return { text: lines.join("\n"), replyMarkup: dashboardKeyboard(dashboardUrl, "Open WARN backlog") };
}
