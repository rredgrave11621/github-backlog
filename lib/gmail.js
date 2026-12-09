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
  const recipientEmail = normalizeEmail(value?.recipientEmail, "sample recipient");
  const appPassword = String(value?.appPassword || "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(appPassword)) {
    throw new Error("Enter the 16-character Google App Password, not your normal account password.");
  }
  return { senderEmail, appPassword, recipientEmail };
}

export function resolveGmailConfigUpdate(value, currentConfig = null) {
  const suppliedPassword = String(value?.appPassword || "").trim();
  if (suppliedPassword || !currentConfig) {
    return { config: normalizeGmailConfig(value), credentialsChanged: true };
  }
  const current = normalizeGmailConfig(currentConfig);
  const requestedSender = String(value?.senderEmail || current.senderEmail).trim().toLowerCase();
  if (requestedSender !== current.senderEmail) {
    throw new Error("Enter the Google App Password when changing the sender account.");
  }
  return {
    config: normalizeGmailConfig({
      senderEmail: current.senderEmail,
      appPassword: current.appPassword,
      recipientEmail: value?.recipientEmail
    }),
    credentialsChanged: false
  };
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

export async function sendGmailMessage(value, message, {
  recipientEmail = null,
  createTransportImpl = nodemailer.createTransport
} = {}) {
  const config = normalizeGmailConfig(value);
  const destination = recipientEmail ? normalizeEmail(recipientEmail, "recipient") : config.recipientEmail;
  const subject = String(message?.subject || "").replace(/[\r\n]+/g, " ").trim().slice(0, 180);
  const text = String(message?.text || "").trim();
  const html = String(message?.html || "").trim();
  if (!subject || !text || !html) throw new Error("Gmail messages require a subject, text body, and HTML body.");
  const transport = gmailTransport(config, createTransportImpl);
  try {
    return await transport.sendMail({
      from: { name: "Backlog Atlas", address: config.senderEmail },
      to: destination,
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

function reportDashboardUrl(base, org, person) {
  const dashboard = safeUrl(base);
  if (!dashboard || !org) return "";
  const url = new URL(dashboard);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/${person ? "members" : "backlog"}`;
  url.search = "";
  url.hash = "";
  url.searchParams.set("org", org);
  if (person) url.searchParams.set("person", person);
  return url.toString();
}

function localTimestamp(value, timezone = "Asia/Ho_Chi_Minh") {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "time unavailable";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short"
  }).format(parsed);
}

function localReportDate(value, timezone = "Asia/Ho_Chi_Minh") {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "date unavailable";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone, day: "2-digit", month: "2-digit", year: "numeric"
  }).format(parsed);
}

function htmlDocument(title, sections, { dashboardUrl, dashboardLabel }) {
  const dashboard = safeUrl(dashboardUrl);
  return `<!doctype html><html><body style="margin:0;background:#f4f7f2;color:#102b21;font-family:Arial,sans-serif"><div style="max-width:680px;margin:0 auto;padding:24px"><div style="background:#123f30;color:#fff;border-radius:14px 14px 0 0;padding:20px 24px"><div style="color:#c6f05b;font-size:12px;letter-spacing:.12em;font-weight:700">BACKLOG ATLAS</div><h1 style="margin:8px 0 0;font-size:24px">${escapeHtml(title)}</h1></div><div style="background:#fff;border:1px solid #dbe3dc;border-top:0;border-radius:0 0 14px 14px;padding:22px 24px">${sections.join("")}${dashboard ? `<p style="margin:24px 0 0"><a href="${escapeHtml(dashboard)}" style="display:inline-block;padding:11px 16px;border-radius:8px;background:#c6f05b;color:#123f30;text-decoration:none;font-weight:700">${escapeHtml(dashboardLabel)}</a></p>` : ""}</div></div></body></html>`;
}

function humanBacklogPerson(person) {
  const id = String(person?.id || "");
  const login = String(person?.login || id);
  return Boolean(login)
    && !["unassigned", "unknown", "unowned-pr"].includes(id)
    && !id.startsWith("team-") && !/coderabbit|qodo|\[bot\]/i.test(`${id} ${login}`);
}

function personalBacklogCandidate(person) {
  return Boolean(person?.items?.length) && humanBacklogPerson(person);
}

export function selectHighestBacklogPerson(backlog) {
  return [...(backlog?.people || [])].filter(personalBacklogCandidate).sort((a, b) =>
    Number(b.items?.length || 0) - Number(a.items?.length || 0)
    || Number(b.neglectScore || 0) - Number(a.neglectScore || 0)
    || String(a.login || a.id).localeCompare(String(b.login || b.id))
  )[0] || null;
}

function sortedBacklogItems(person) {
  return [...(person?.items || [])].sort((a, b) =>
    Number(b.score || 0) - Number(a.score || 0)
    || Number(b.age || 0) - Number(a.age || 0)
    || String(a.repository || "").localeCompare(String(b.repository || ""))
    || Number(a.number || 0) - Number(b.number || 0)
  );
}

function managerItemPalette(level) {
  return {
    nuke: { accent: "#9f1239", background: "#fff1f3", border: "#e11d48" },
    crit: { accent: "#b42318", background: "#fff3e8", border: "#f04438" },
    warn: { accent: "#745100", background: "#fff8db", border: "#e4ad39" },
    new: { accent: "#37651d", background: "#eff8e8", border: "#68a93e" }
  }[String(level || "new").toLowerCase()] || { accent: "#52635c", background: "#f4f7f2", border: "#89968e" };
}

export function rankManagerSummaryPeople(backlog) {
  return [...(backlog?.people || [])].filter(personalBacklogCandidate).sort((a, b) =>
    Number(b.neglectScore || 0) - Number(a.neglectScore || 0)
    || Number(b.items?.length || 0) - Number(a.items?.length || 0)
    || String(a.login || a.id).localeCompare(String(b.login || b.id))
  ).map((person) => ({ person, topItem: sortedBacklogItems(person)[0] }));
}

function itemBucket(item) {
  if (item.kind === "issue") return "Assigned issues";
  if (item.kind === "review" || item.bucket === "reviews") return "Pending review requests";
  return "Authored pull requests";
}

export function buildGmailPersonBacklogMessage(backlog, person, {
  dashboardUrl = "", timezone = "Asia/Ho_Chi_Minh", sample = false
} = {}) {
  if (!humanBacklogPerson(person)) throw new Error("A personal Gmail report requires a human GitHub member.");
  const login = String(person.login || person.id);
  const items = sortedBacklogItems(person);
  const levels = { new: 0, warn: 0, crit: 0, nuke: 0 };
  for (const item of items) levels[String(item.level || "new").toLowerCase()] = (levels[String(item.level || "new").toLowerCase()] || 0) + 1;
  const priorityItems = {
    nuke: items.filter((item) => String(item.level || "").toLowerCase() === "nuke"),
    crit: items.filter((item) => String(item.level || "").toLowerCase() === "crit")
  };
  const counts = new Map([
    ["Authored pull requests", 0],
    ["Assigned issues", 0],
    ["Pending review requests", 0]
  ]);
  for (const item of items) counts.set(itemBucket(item), (counts.get(itemBucket(item)) || 0) + 1);
  const personUrl = reportDashboardUrl(dashboardUrl, backlog.org, login);
  const prefix = sample ? "SAMPLE · " : "";
  const lines = [
    `${prefix}Weekly personal backlog — @${login}`,
    `Organization: ${backlog.org}`,
    `Generated: ${localTimestamp(backlog.generatedAt, timezone)}`,
    `Open actions: ${items.length} | Neglect score: ${Number(person.neglectScore || 0)} pts`,
    `NUKE ${levels.nuke || 0} | CRIT ${levels.crit || 0} | WARN ${levels.warn || 0} | NEW ${levels.new || 0}`,
    ...[...counts].map(([name, count]) => `${name}: ${count}`),
    "",
    "Priority detail — ranked by points:"
  ];
  const renderItem = (item, rank) => {
    const reference = `${item.repository}#${Number(item.number || 0)}`;
    const url = safeUrl(item.url);
    const flags = [item.ghost ? "GHOST" : "", Number(item.botTouchCount || item.botTouches || 0) ? `BOT ×${Number(item.botTouchCount || item.botTouches || 0)}` : ""].filter(Boolean);
    return `<tr><td style="padding:13px 12px;border-top:1px solid #e7ece8;vertical-align:top;color:#647169;font-weight:700">${rank}</td><td style="padding:13px 8px;border-top:1px solid #e7ece8;vertical-align:top"><div style="margin-bottom:5px;font-weight:700">${url ? `<a href="${escapeHtml(url)}" style="color:#145c45;text-decoration:none">${escapeHtml(reference)}</a>` : escapeHtml(reference)}</div><div style="color:#243c33;line-height:1.4">${escapeHtml(String(item.title || ""))}</div>${flags.length ? `<div style="margin-top:6px;color:#745100;font-size:12px;font-weight:700">${escapeHtml(flags.join(" · "))}</div>` : ""}</td><td style="padding:13px 12px;border-top:1px solid #e7ece8;vertical-align:top;text-align:right;white-space:nowrap"><b style="font-size:16px;color:#172b23">+${Number(item.score || 0)}</b><div style="margin-top:3px;color:#647169;font-size:12px">${Number(item.age || 0)} days</div></td></tr>`;
  };
  const prioritySection = (level, label, icon, accent, background) => {
    const levelItems = priorityItems[level];
    return `<div style="margin-top:18px;border:1px solid ${accent};border-radius:10px;overflow:hidden"><div style="padding:11px 14px;background:${background};color:${accent};font-weight:700">${icon} ${label} <span style="font-weight:400">· ${levelItems.length} item${levelItems.length === 1 ? "" : "s"}</span></div>${levelItems.length ? `<table role="presentation" style="width:100%;border-collapse:collapse"><tbody>${levelItems.map((item, index) => renderItem(item, index + 1)).join("")}</tbody></table>` : `<p style="margin:0;padding:14px;color:#647169">No ${label} items.</p>`}</div>`;
  };
  const appendPriorityText = (level, label) => {
    const levelItems = priorityItems[level];
    lines.push("", `${label} (${levelItems.length})`);
    if (!levelItems.length) lines.push(`No ${label} items.`);
    for (const [index, item] of levelItems.entries()) {
      const reference = `${item.repository}#${Number(item.number || 0)}`;
      const url = safeUrl(item.url);
      const flags = [item.ghost ? "GHOST" : "", Number(item.botTouchCount || item.botTouches || 0) ? `BOT ×${Number(item.botTouchCount || item.botTouches || 0)}` : ""].filter(Boolean);
      lines.push(`${index + 1}. +${Number(item.score || 0)} pts · ${Number(item.age || 0)}d${flags.length ? ` · ${flags.join(" · ")}` : ""} · ${reference} · ${String(item.title || "")}${url ? `\n   ${url}` : ""}`);
    }
  };
  appendPriorityText("nuke", "NUKE");
  appendPriorityText("crit", "CRIT");
  lines.push("", `WARN ${levels.warn || 0} and NEW ${levels.new || 0} are summarized above; their item details are omitted.`);
  if (personUrl) lines.push("", `Personal dashboard: ${personUrl}`);
  const sections = [
    sample ? `<p style="margin-top:0;padding:10px 12px;border-radius:8px;background:#fff4d6;color:#6b4b00"><b>Sample delivery:</b> this is the highest-action person's real report, sent only to the configured test recipient.</p>` : "",
    `<p style="margin-top:0;color:#647169">${escapeHtml(backlog.org)} · ${escapeHtml(localTimestamp(backlog.generatedAt, timezone))}</p>`,
    `<h2 style="margin:0 0 14px;font-size:19px">@${escapeHtml(login)} · personal report card</h2>`,
    `<table role="presentation" style="width:100%;border-collapse:separate;border-spacing:8px 0;margin:0 -8px 16px"><tr><td style="width:50%;padding:14px;border-radius:9px;background:#eef5ef"><div style="color:#647169;font-size:12px;text-transform:uppercase;letter-spacing:.06em">Open actions</div><div style="margin-top:4px;font-size:25px;font-weight:700">${items.length}</div></td><td style="width:50%;padding:14px;border-radius:9px;background:#eef5ef"><div style="color:#647169;font-size:12px;text-transform:uppercase;letter-spacing:.06em">Neglect score</div><div style="margin-top:4px;font-size:25px;font-weight:700">${Number(person.neglectScore || 0)} <span style="font-size:13px">pts</span></div></td></tr></table>`,
    `<table role="presentation" style="width:100%;border-collapse:collapse;margin-bottom:15px"><tr><td style="padding:9px 6px;text-align:center;background:#ffe4e7;color:#9f1239"><b>${levels.nuke || 0}</b><br><span style="font-size:11px">NUKE</span></td><td style="padding:9px 6px;text-align:center;background:#fff0e0;color:#b42318"><b>${levels.crit || 0}</b><br><span style="font-size:11px">CRIT</span></td><td style="padding:9px 6px;text-align:center;background:#fff7d6;color:#745100"><b>${levels.warn || 0}</b><br><span style="font-size:11px">WARN</span></td><td style="padding:9px 6px;text-align:center;background:#e8f5dd;color:#37651d"><b>${levels.new || 0}</b><br><span style="font-size:11px">NEW</span></td></tr></table>`,
    `<p style="margin:0;color:#52635c;line-height:1.6">${[...counts].map(([name, count]) => `<b>${escapeHtml(name)}:</b> ${count}`).join(" &nbsp;·&nbsp; ")}</p>`,
    ...(items.length ? [
      `<h2 style="margin:24px 0 4px;font-size:17px">Priority detail</h2><p style="margin:0;color:#647169;font-size:13px">Ranked by neglect points, highest first. Age breaks equal scores.</p>`,
      prioritySection("nuke", "NUKE", "🚨", "#9f1239", "#ffe4e7"),
      prioritySection("crit", "CRIT", "🔴", "#b42318", "#fff0e0"),
      `<p style="margin:16px 0 0;padding:10px 12px;border-radius:8px;background:#f6f8f6;color:#647169;font-size:12px">WARN (${levels.warn || 0}) and NEW (${levels.new || 0}) remain in the summary only.</p>`
    ] : [
      `<p style="margin:22px 0 0;padding:16px;border-radius:9px;background:#eff8e8;color:#37651d;font-weight:700">All clear — no open backlog actions in this snapshot.</p>`
    ])
  ];
  return {
    subject: `[Backlog Atlas] ${sample ? "SAMPLE · " : ""}Personal Report ${localReportDate(backlog.generatedAt, timezone)}`,
    text: lines.join("\n"),
    html: htmlDocument(`${prefix}@${login} weekly backlog`, sections, {
      dashboardUrl: personUrl, dashboardLabel: "Open personal dashboard"
    })
  };
}

export function buildGmailManagerSummaryMessage(backlog, {
  dashboardUrl = "", timezone = "Asia/Ho_Chi_Minh", sample = false
} = {}) {
  const ranking = rankManagerSummaryPeople(backlog);
  const openActions = ranking.reduce((total, entry) => total + Number(entry.person.items?.length || 0), 0);
  const neglectScore = ranking.reduce((total, entry) => total + Number(entry.person.neglectScore || 0), 0);
  const backlogUrl = reportDashboardUrl(dashboardUrl, backlog.org);
  const prefix = sample ? "SAMPLE · " : "";
  const lines = [
    `${prefix}Manager weekly summary — ${backlog.org}`,
    `Generated: ${localTimestamp(backlog.generatedAt, timezone)}`,
    `Members with open actions: ${ranking.length} | Open actions: ${openActions} | Neglect score: ${neglectScore} pts`,
    "",
    "Member ranking — highest neglect score first:"
  ];
  const rows = ranking.map(({ person, topItem }, index) => {
    const login = String(person.login || person.id);
    const reference = `${topItem.repository}#${Number(topItem.number || 0)}`;
    const itemUrl = safeUrl(topItem.url);
    const personUrl = reportDashboardUrl(dashboardUrl, backlog.org, login);
    const severity = String(topItem.level || "new").toUpperCase();
    const palette = managerItemPalette(topItem.level);
    const flags = [topItem.ghost ? "GHOST" : "", Number(topItem.botTouchCount || topItem.botTouches || 0) ? `BOT ×${Number(topItem.botTouchCount || topItem.botTouches || 0)}` : ""].filter(Boolean);
    lines.push(
      `${index + 1}. @${login} — ${Number(person.neglectScore || 0)} pts — ${Number(person.items?.length || 0)} open actions`,
      `   Highest item: ${severity}${flags.length ? ` · ${flags.join(" · ")}` : ""} · ${reference} · ${Number(topItem.age || 0)}d · +${Number(topItem.score || 0)} pts`,
      `   ${String(topItem.title || "")}`
    );
    if (itemUrl) lines.push(`   ${itemUrl}`);
    if (personUrl) lines.push(`   Person dashboard: ${personUrl}`);
    return `<tr><td style="padding:14px 10px;border-top:1px solid #e7ece8;vertical-align:top;color:#647169;font-size:16px;font-weight:700">${index + 1}</td><td style="padding:14px 8px;border-top:1px solid #e7ece8;vertical-align:top"><div style="font-size:15px;font-weight:700">${personUrl ? `<a href="${escapeHtml(personUrl)}" style="color:#145c45;text-decoration:none">@${escapeHtml(login)}</a>` : `@${escapeHtml(login)}`}</div><div style="margin-top:4px;color:#647169;font-size:12px">${Number(person.items?.length || 0)} open action${Number(person.items?.length || 0) === 1 ? "" : "s"}</div><div style="margin-top:9px;padding:10px 11px;border-left:4px solid ${palette.border};border-radius:6px;background:${palette.background};color:#243c33;font-size:13px;line-height:1.45"><span style="display:inline-block;padding:2px 6px;border-radius:4px;background:${palette.accent};color:#fff;font-size:11px;font-weight:700;letter-spacing:.03em">${escapeHtml(severity)}</span>${flags.length ? ` &nbsp;<b style="color:${palette.accent}">${escapeHtml(flags.join(" · "))}</b>` : ""}<span style="color:${palette.accent}"> · </span>${itemUrl ? `<a href="${escapeHtml(itemUrl)}" style="color:${palette.accent};font-weight:700">${escapeHtml(reference)}</a>` : escapeHtml(reference)} · ${Number(topItem.age || 0)}d · +${Number(topItem.score || 0)} pts<br><span style="display:inline-block;margin-top:4px">${escapeHtml(String(topItem.title || ""))}</span></div></td><td style="padding:14px 10px;border-top:1px solid #e7ece8;vertical-align:top;text-align:right;white-space:nowrap"><b style="font-size:18px;color:${palette.accent}">${Number(person.neglectScore || 0)}</b><div style="margin-top:3px;color:#647169;font-size:11px">points</div></td></tr>`;
  });
  if (!ranking.length) lines.push("No human-owned open backlog in this snapshot.");
  if (backlogUrl) lines.push("", `Organization dashboard: ${backlogUrl}`);
  const sections = [
    sample ? `<p style="margin-top:0;padding:10px 12px;border-radius:8px;background:#fff4d6;color:#6b4b00"><b>Manager sample:</b> this real organization summary was sent only to the configured sample recipient.</p>` : "",
    `<p style="margin-top:0;color:#647169">${escapeHtml(backlog.org)} · ${escapeHtml(localTimestamp(backlog.generatedAt, timezone))}</p>`,
    `<h2 style="margin:0 0 14px;font-size:19px">Manager report card</h2>`,
    `<table role="presentation" style="width:100%;border-collapse:separate;border-spacing:7px 0;margin:0 -7px 20px"><tr><td style="padding:13px;border-radius:9px;background:#eef5ef;text-align:center"><div style="color:#647169;font-size:11px;text-transform:uppercase">Members</div><div style="margin-top:4px;font-size:23px;font-weight:700">${ranking.length}</div></td><td style="padding:13px;border-radius:9px;background:#eef5ef;text-align:center"><div style="color:#647169;font-size:11px;text-transform:uppercase">Open actions</div><div style="margin-top:4px;font-size:23px;font-weight:700">${openActions}</div></td><td style="padding:13px;border-radius:9px;background:#eef5ef;text-align:center"><div style="color:#647169;font-size:11px;text-transform:uppercase">Neglect score</div><div style="margin-top:4px;font-size:23px;font-weight:700">${neglectScore}</div></td></tr></table>`,
    `<h2 style="margin:0 0 4px;font-size:17px">Member ranking</h2><p style="margin:0 0 12px;color:#647169;font-size:13px">Highest neglect score first. Each person shows only their highest-scoring open item.</p>`,
    ranking.length ? `<table role="presentation" style="width:100%;border-collapse:collapse;border:1px solid #dbe3dc;border-radius:10px"><tbody>${rows.join("")}</tbody></table>` : `<p style="padding:16px;border-radius:9px;background:#eef5ef;color:#52635c">No human-owned open backlog in this snapshot.</p>`
  ];
  return {
    subject: `[Backlog Atlas] ${sample ? "SAMPLE · " : ""}Report ${localReportDate(backlog.generatedAt, timezone)}`,
    text: lines.join("\n"),
    html: htmlDocument(`${prefix}${backlog.org} · manager summary`, sections, {
      dashboardUrl: backlogUrl, dashboardLabel: "Open organization backlog"
    }),
    memberCount: ranking.length,
    actionCount: openActions
  };
}
