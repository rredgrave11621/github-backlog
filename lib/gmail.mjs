import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import nodemailer from "nodemailer";

const EMAIL = /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/;

export function gmailConfigPath(env = process.env) {
  if (env.GMAIL_CONFIG_FILE) return resolve(env.GMAIL_CONFIG_FILE);
  return resolve(env.DATA_DIR || "data", "gmail.json");
}

function normalizeEmail(value, label) {
  const email = String(value || "").trim().toLowerCase();
  if (!EMAIL.test(email) || /[\r\n]/.test(email)) throw new Error(`Enter a valid ${label} email address.`);
  return email;
}

export function normalizeGmailConfig(value) {
  const senderEmail = normalizeEmail(value?.senderEmail, "Google account");
  const recipientEmail = normalizeEmail(value?.recipientEmail, "report recipient");
  const appPassword = String(value?.appPassword || "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(appPassword)) {
    throw new Error("Enter the 16-character Google App Password, not your normal account password.");
  }
  return { senderEmail, appPassword, recipientEmail };
}

export async function readStoredGmailConfig(path = gmailConfigPath()) {
  try {
    return normalizeGmailConfig(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function publicStatus(config, updatedAt) {
  return {
    configured: Boolean(config),
    senderEmail: config?.senderEmail || null,
    recipientEmail: config?.recipientEmail || null,
    updatedAt
  };
}

export async function storedGmailStatus(path = gmailConfigPath()) {
  try {
    const details = await stat(path);
    return publicStatus(await readStoredGmailConfig(path), details.mtime.toISOString());
  } catch (error) {
    if (error.code === "ENOENT") return publicStatus(null, null);
    throw error;
  }
}

export async function saveStoredGmailConfig(value, path = gmailConfigPath()) {
  const config = normalizeGmailConfig(value);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(config)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  await rename(temporary, path);
  return publicStatus(config, (await stat(path)).mtime.toISOString());
}

export async function removeStoredGmailConfig(path = gmailConfigPath()) {
  try {
    await unlink(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function gmailTransport(config, createTransportImpl = nodemailer.createTransport) {
  return createTransportImpl({
    service: "gmail",
    auth: { user: config.senderEmail, pass: config.appPassword },
    pool: false,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000
  });
}

export async function verifyGmailConfig(value, { createTransportImpl = nodemailer.createTransport } = {}) {
  const config = normalizeGmailConfig(value);
  const transport = gmailTransport(config, createTransportImpl);
  try {
    await transport.verify();
    return config;
  } catch (error) {
    throw new Error(`Gmail could not verify this account and App Password: ${String(error?.message || error).slice(0, 220)}`);
  } finally {
    transport.close?.();
  }
}

export async function sendGmailMessage(value, message, { createTransportImpl = nodemailer.createTransport } = {}) {
  const config = normalizeGmailConfig(value);
  const subject = String(message?.subject || "").replace(/[\r\n]+/g, " ").trim().slice(0, 180);
  const text = String(message?.text || "").trim();
  const html = String(message?.html || "").trim();
  if (!subject || !text || !html) throw new Error("Gmail messages require a subject, text body, and HTML body.");
  const transport = gmailTransport(config, createTransportImpl);
  try {
    return await transport.sendMail({
      from: { name: "Backlog Atlas", address: config.senderEmail },
      to: config.recipientEmail,
      subject,
      text,
      html
    });
  } finally {
    transport.close?.();
  }
}

function escapeHtml(value) {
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

function localTimestamp(value, timezone = "Asia/Ho_Chi_Minh") {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "time unavailable";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short"
  }).format(parsed);
}

function htmlDocument(title, sections, dashboardUrl = "") {
  const dashboard = safeUrl(dashboardUrl);
  return `<!doctype html><html><body style="margin:0;background:#f4f7f2;color:#102b21;font-family:Arial,sans-serif"><div style="max-width:680px;margin:0 auto;padding:24px"><div style="background:#123f30;color:#fff;border-radius:14px 14px 0 0;padding:20px 24px"><div style="color:#c6f05b;font-size:12px;letter-spacing:.12em;font-weight:700">BACKLOG ATLAS</div><h1 style="margin:8px 0 0;font-size:24px">${escapeHtml(title)}</h1></div><div style="background:#fff;border:1px solid #dbe3dc;border-top:0;border-radius:0 0 14px 14px;padding:22px 24px">${sections.join("")}${dashboard ? `<p style="margin:24px 0 0"><a href="${escapeHtml(dashboard)}" style="display:inline-block;padding:11px 16px;border-radius:8px;background:#c6f05b;color:#123f30;text-decoration:none;font-weight:700">Open Backlog Atlas</a></p>` : ""}</div></div></body></html>`;
}

function humanPerson(person) {
  const id = String(person?.id || "");
  const login = String(person?.login || id);
  return person?.items?.length && Number(person.neglectScore || 0) > 0
    && !["unassigned", "unknown", "unowned-pr"].includes(id)
    && !id.startsWith("team-") && !/coderabbit|qodo|\[bot\]/i.test(`${id} ${login}`);
}

export function buildGmailOverallMessage(backlog, testHealth = null, {
  dashboardUrl = "", timezone = "Asia/Ho_Chi_Minh"
} = {}) {
  const summary = backlog.summary || {};
  const total = Number(summary.totalActions || 0);
  const nuke = Number(summary.nukeActions ?? summary.nuke ?? 0);
  const crit = Number(summary.criticalActions ?? summary.critical ?? 0);
  const fresh = Number(summary.newActions ?? summary.new ?? 0);
  const warn = Math.max(0, total - nuke - crit - fresh);
  const leaders = (backlog.people || []).filter(humanPerson)
    .sort((a, b) => Number(b.neglectScore || 0) - Number(a.neglectScore || 0)).slice(0, 3);
  const lines = [
    `Backlog Atlas overall report — ${backlog.org}`,
    `Generated: ${localTimestamp(backlog.generatedAt, timezone)}`,
    `Open actions: ${total} | Neglect score: ${Number(summary.neglectScore || 0)} pts`,
    `NUKE ${nuke} | CRIT ${crit} | WARN ${warn} | NEW ${fresh} | GHOST ${Number(summary.ghostActions ?? summary.ghosts ?? 0)}`
  ];
  const sections = [
    `<p style="margin-top:0;color:#647169">${escapeHtml(backlog.org)} · ${escapeHtml(localTimestamp(backlog.generatedAt, timezone))}</p>`,
    `<h2 style="font-size:17px">🚦 Backlog health</h2><p><b>Open actions:</b> ${total} &nbsp;·&nbsp; <b>Neglect score:</b> ${Number(summary.neglectScore || 0)} pts</p><p>🚨 NUKE <b>${nuke}</b> &nbsp; 🔴 CRIT <b>${crit}</b> &nbsp; 🟡 WARN <b>${warn}</b> &nbsp; 🟢 NEW <b>${fresh}</b> &nbsp; 👻 GHOST <b>${Number(summary.ghostActions ?? summary.ghosts ?? 0)}</b></p>`
  ];
  if (testHealth?.summary) {
    lines.push(`Tests: runs in CI ${Number(testHealth.summary.runsInCi || 0)} | present, not running ${Number(testHealth.summary.presentButNotRunning || 0)} | no tests ${Number(testHealth.summary.noTests || 0)}`);
    sections.push(`<h2 style="font-size:17px">🧪 Repository test health</h2><p>✅ Runs in CI <b>${Number(testHealth.summary.runsInCi || 0)}</b><br>🟠 Tests present, not running <b>${Number(testHealth.summary.presentButNotRunning || 0)}</b><br>⚫ No tests <b>${Number(testHealth.summary.noTests || 0)}</b></p>`);
  }
  lines.push("", "Neglect leaderboard:");
  const leaderRows = leaders.map((person, index) => {
    const worst = [...person.items].sort((a, b) => Number(b.score || 0) - Number(a.score || 0) || Number(b.age || 0) - Number(a.age || 0))[0];
    const reference = `${worst.repository}#${Number(worst.number || 0)}`;
    lines.push(`${index + 1}. @${person.login || person.id} — ${Number(person.neglectScore || 0)} pts — ${String(worst.level || "warn").toUpperCase()} ${reference} (${Number(worst.age || 0)}d)`);
    const url = safeUrl(worst.url);
    return `<li style="margin:8px 0"><b>@${escapeHtml(person.login || person.id)}</b> · ${Number(person.neglectScore || 0)} pts<br>${escapeHtml(String(worst.level || "warn").toUpperCase())} · ${url ? `<a href="${escapeHtml(url)}">${escapeHtml(reference)}</a>` : escapeHtml(reference)} · ${Number(worst.age || 0)}d</li>`;
  });
  sections.push(`<h2 style="font-size:17px">🏆 Neglect leaderboard</h2>${leaderRows.length ? `<ol style="padding-left:22px">${leaderRows.join("")}</ol>` : "<p>No scored human backlog today.</p>"}`);
  if (safeUrl(dashboardUrl)) lines.push("", `Dashboard: ${safeUrl(dashboardUrl)}`);
  return {
    subject: `[Backlog Atlas] ${backlog.org} overall report`,
    text: lines.join("\n"),
    html: htmlDocument(`Overall report · ${backlog.org}`, sections, dashboardUrl)
  };
}

export function buildGmailPriorityReminder({ person, item }, { dashboardUrl = "", acknowledgementUrl = "" } = {}) {
  const login = String(person.login || person.id);
  const severity = String(item.level || "crit").toUpperCase();
  const reference = `${item.repository}#${Number(item.number || 0)}`;
  const itemUrl = safeUrl(item.url);
  const acknowledge = safeUrl(acknowledgementUrl);
  const personUrl = safeUrl(dashboardUrl) ? `${safeUrl(dashboardUrl).replace(/\/$/, "")}/?person=${encodeURIComponent(login)}` : "";
  const text = [`Priority backlog reminder · ${severity}`, `Owner: @${login}`, `${reference} · ${Number(item.age || 0)} days · +${Number(item.score || 0)} pts`, String(item.title || "")];
  if (itemUrl) text.push(`GitHub: ${itemUrl}`);
  if (acknowledge) text.push(`Acknowledge for 24h: ${acknowledge}`);
  if (personUrl) text.push(`Person backlog: ${personUrl}`);
  const links = [
    acknowledge ? `<a href="${escapeHtml(acknowledge)}" style="display:inline-block;margin:8px 8px 0 0;padding:10px 14px;border-radius:7px;background:#c6f05b;color:#123f30;text-decoration:none;font-weight:700">Acknowledge for 24h</a>` : "",
    personUrl ? `<a href="${escapeHtml(personUrl)}" style="display:inline-block;margin-top:8px;padding:10px 14px;border-radius:7px;border:1px solid #b8c6bc;color:#123f30;text-decoration:none;font-weight:700">Open person's backlog</a>` : ""
  ].join("");
  return {
    subject: `[${severity}] @${login} · ${reference}`,
    text: text.join("\n"),
    html: htmlDocument(`Priority reminder · ${severity}`, [
      `<p><b>Owner:</b> @${escapeHtml(login)}</p><p><b>${itemUrl ? `<a href="${escapeHtml(itemUrl)}">${escapeHtml(reference)}</a>` : escapeHtml(reference)}</b> · ${Number(item.age || 0)} days · +${Number(item.score || 0)} pts</p><p>${escapeHtml(String(item.title || ""))}</p><p>${links}</p>`
    ])
  };
}

export function buildGmailWarnDigest(backlog, candidates, { dashboardUrl = "", totalCount = candidates.length } = {}) {
  const items = candidates.map(({ person, item }) => ({
    login: String(person.login || person.id), reference: `${item.repository}#${Number(item.number || 0)}`,
    age: Number(item.age || 0), score: Number(item.score || 0), title: String(item.title || ""), url: safeUrl(item.url)
  }));
  return {
    subject: `[WARN] ${backlog.org} · ${totalCount} stale actions`,
    text: [`WARN backlog digest — ${backlog.org}`, `${totalCount} stale actions; showing ${items.length}.`, ...items.map((item) => `@${item.login} · ${item.reference} · ${item.age}d · +${item.score} pts · ${item.title}`), safeUrl(dashboardUrl) ? `Dashboard: ${safeUrl(dashboardUrl)}` : ""].filter(Boolean).join("\n"),
    html: htmlDocument(`WARN backlog digest · ${backlog.org}`, [
      `<p><b>${totalCount}</b> stale actions need attention. Showing ${items.length}.</p><ul style="padding-left:20px">${items.map((item) => `<li style="margin:9px 0"><b>@${escapeHtml(item.login)}</b> · ${item.url ? `<a href="${escapeHtml(item.url)}">${escapeHtml(item.reference)}</a>` : escapeHtml(item.reference)} · ${item.age}d · +${item.score} pts<br>${escapeHtml(item.title.slice(0, 180))}</li>`).join("")}</ul>`
    ], dashboardUrl)
  };
}

export function buildGmailAcknowledgementConfirmation(item, acknowledgement, { timezone = "Asia/Ho_Chi_Minh" } = {}) {
  const reference = `${item.repository}#${Number(item.number || 0)}`;
  const until = localTimestamp(acknowledgement.snoozedUntil, timezone);
  return {
    subject: `[Acknowledged 24h] @${item.githubLogin} · ${reference}`,
    text: `Reminder acknowledged for 24h\n@${item.githubLogin} · ${reference}\nPaused until ${until}.\nIf unresolved then, reminders resume automatically.`,
    html: htmlDocument("Reminder acknowledged for 24h", [`<p><b>@${escapeHtml(item.githubLogin)}</b> · ${escapeHtml(reference)}</p><p>🔕 Paused until <b>${escapeHtml(until)}</b>.</p><p>If the action is still unresolved then, reminders resume automatically.</p>`])
  };
}

export function buildGmailAcknowledgementExpired({ person, item }, acknowledgement, { timezone = "Asia/Ho_Chi_Minh" } = {}) {
  const login = String(person.login || person.id);
  const severity = String(item.level || "crit").toUpperCase();
  const reference = `${item.repository}#${Number(item.number || 0)}`;
  const itemUrl = safeUrl(item.url);
  const ended = localTimestamp(acknowledgement.snoozedUntil, timezone);
  return {
    subject: `[${severity} unresolved] Acknowledgement expired · @${login}`,
    text: `Acknowledgement expired · ${severity} still unresolved\n@${login} · ${reference} · ${Number(item.age || 0)} days · +${Number(item.score || 0)} pts\nThe 24-hour pause ended at ${ended}.\nPriority reminders are active again.${itemUrl ? `\nGitHub: ${itemUrl}` : ""}`,
    html: htmlDocument(`Acknowledgement expired · ${severity} still unresolved`, [`<p><b>@${escapeHtml(login)}</b> · ${itemUrl ? `<a href="${escapeHtml(itemUrl)}">${escapeHtml(reference)}</a>` : escapeHtml(reference)} · ${Number(item.age || 0)} days · +${Number(item.score || 0)} pts</p><p>The 24-hour pause ended at <b>${escapeHtml(ended)}</b>.</p><p>🔔 Priority reminders are active again.</p>`])
  };
}
