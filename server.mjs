import { createServer } from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { activePolicy, collectBacklog } from "./lib/github-backlog.mjs";
import { ghJson } from "./lib/gh-client.mjs";
import {
  removeStoredGithubToken,
  resolveGithubToken,
  saveStoredGithubToken,
  storedGithubCredentialStatus
} from "./lib/github-credentials.mjs";
import { getAdminSession, loginAdmin, logoutAdmin, setupAdmin } from "./lib/admin-auth.mjs";
import { summarizePeople } from "./lib/summaries.mjs";
import { loadLatestSnapshot } from "./lib/snapshot-store.mjs";
import { publicPolicy } from "./lib/policy.mjs";
import { loadLatestTestHealth } from "./lib/repo-test-health-store.mjs";
import {
  loadTestHealthAuditStatus,
  queueTestHealthAudit,
  saveTestHealthAuditSchedule,
  validateTestHealthAuditSchedule
} from "./lib/repository-audit-schedule.mjs";
import {
  loadContainerScanStatus,
  loadLatestContainerSecurityReport,
  queueContainerScan,
  saveContainerScanSchedule,
  validateContainerScanSchedule
} from "./lib/container-security-store.mjs";
import { loadLatestCiInventory } from "./lib/ci-inventory-store.mjs";
import { loadOrganizationRegistry, normalizeOrganization } from "./lib/organization-registry.mjs";
import { defaultDeliverySchedule, validateDeliverySchedule } from "./lib/delivery-schedule.mjs";
import { checkMariaDb, closeMariaDbPool, mariaDbRequired } from "./lib/mariadb.mjs";
import {
  buildGoogleChatAcknowledgementConfirmation,
  buildGoogleChatLeaderboardMessage,
  buildGoogleChatRootMessage,
  postGoogleChatMessage,
  readStoredGoogleChatWebhook,
  removeStoredGoogleChatWebhook,
  saveStoredGoogleChatWebhook,
  storedGoogleChatWebhookStatus
} from "./lib/google-chat-webhook.mjs";
import {
  listGoogleChatDeliveries,
  listGoogleChatRecipients,
  saveGoogleChatRecipients
} from "./lib/google-chat-delivery-store.mjs";
import {
  buildTelegramAcknowledgementConfirmation,
  buildTelegramOverallMessage,
  readStoredTelegramConfig,
  removeStoredTelegramConfig,
  saveStoredTelegramConfig,
  sendTelegramMessage,
  storedTelegramStatus,
  verifyTelegramConfig
} from "./lib/telegram.mjs";
import {
  buildGmailAcknowledgementConfirmation,
  buildGmailOverallMessage,
  readStoredGmailConfig,
  removeStoredGmailConfig,
  saveStoredGmailConfig,
  sendGmailMessage,
  storedGmailStatus,
  verifyGmailConfig
} from "./lib/gmail.mjs";
import {
  listOrganizationsFromMariaDb,
  loadDeliveryScheduleFromMariaDb,
  saveDeliveryScheduleToMariaDb
} from "./lib/mariadb-report-store.mjs";
import {
  acknowledgementHours,
  loadAcknowledgementSecret,
  verifyAcknowledgementToken
} from "./lib/reminder-acknowledgements.mjs";
import {
  acknowledgePriorityReminder,
  loadPriorityReminderAcknowledgement
} from "./lib/priority-reminder-store.mjs";

const root = fileURLToPath(new URL("./public", import.meta.url));
const port = Number(process.env.PORT || 4173);
const dataDirectory = resolve(process.env.DATA_DIR || fileURLToPath(new URL("./data", import.meta.url)));
const refreshRequestPath = resolve(dataDirectory, "backlog-refresh-request.json");
const refreshStatusPath = resolve(dataDirectory, "backlog-refresh-status.json");
const organizationRegistryPath = resolve(dataDirectory, "backlog-organizations.json");
const deliverySchedulePath = resolve(dataDirectory, "delivery-schedule.json");
const dashboardUrl = String(process.env.BACKLOG_DASHBOARD_URL || "").trim();
const adminFailures = new Map();
const ADMIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const ADMIN_MAX_FAILURES = 5;
const deliverySettingsAdminRequired = !/^(0|false|no|off)$/i.test(
  String(process.env.DELIVERY_SETTINGS_ADMIN_REQUIRED ?? "true").trim()
);

const contentTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml"
};

function json(response, status, payload, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers
  });
  response.end(JSON.stringify(payload));
}

function reportEtag(kind, report) {
  const identity = `${kind}:${report?.org || ""}:${report?.generatedAt || ""}`;
  const digest = createHash("sha256").update(identity).digest("base64url").slice(0, 20);
  return `"${digest}"`;
}

function sendReport(request, response, report, kind) {
  const etag = reportEtag(kind, report);
  const headers = { "Cache-Control": "private, no-cache", ETag: etag };
  if (request.headers["if-none-match"] === etag) {
    response.writeHead(304, headers);
    return response.end();
  }
  return json(response, 200, report, headers);
}

function cookieValue(request, name) {
  const cookies = String(request.headers.cookie || "").split(";");
  for (const cookie of cookies) {
    const [key, ...parts] = cookie.trim().split("=");
    if (key === name) return decodeURIComponent(parts.join("="));
  }
  return "";
}

function adminSessionToken(request) {
  return cookieValue(request, "backlog_atlas_admin");
}

function adminCookie(request, token, maxAgeSeconds) {
  const secure = request.headers["x-forwarded-proto"] === "https";
  return `backlog_atlas_admin=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;
}

function clearAdminCookie(request) {
  const secure = request.headers["x-forwarded-proto"] === "https";
  return `backlog_atlas_admin=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
}

function secretMatches(candidate, expected) {
  const left = Buffer.from(String(candidate || "").trim());
  const right = Buffer.from(String(expected || "").trim());
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

function adminClientKey(request) {
  // Do not trust a caller-supplied X-Forwarded-For value for throttling. A
  // deployment proxy can enforce its own edge limit; this process uses the
  // actual TCP peer so a browser cannot rotate an arbitrary header.
  return String(request.socket.remoteAddress || "unknown");
}

function adminAttemptAllowed(request) {
  const key = adminClientKey(request);
  const now = Date.now();
  const entry = adminFailures.get(key);
  if (!entry || now - entry.startedAt >= ADMIN_FAILURE_WINDOW_MS) {
    adminFailures.delete(key);
    return true;
  }
  return entry.failures < ADMIN_MAX_FAILURES;
}

function recordAdminFailure(request) {
  const key = adminClientKey(request);
  const now = Date.now();
  const current = adminFailures.get(key);
  const entry = !current || now - current.startedAt >= ADMIN_FAILURE_WINDOW_MS
    ? { failures: 0, startedAt: now }
    : current;
  adminFailures.set(key, { ...entry, failures: entry.failures + 1 });
}

function clearAdminFailures(request) {
  adminFailures.delete(adminClientKey(request));
}

async function requireAdmin(request, response) {
  const session = await getAdminSession(adminSessionToken(request));
  if (!session.authenticated) {
    json(response, 401, { error: "Administrator login required." });
    return null;
  }
  return session;
}

async function requireDeliverySettingsAdmin(request, response) {
  if (!deliverySettingsAdminRequired) return { authenticated: false, temporaryBypass: true };
  return requireAdmin(request, response);
}

async function readJsonFile(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function writeJsonAtomic(path, payload) {
  await mkdir(dataDirectory, { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
}

async function readJsonBody(request, maximumBytes = 4096) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body) > maximumBytes) throw new Error("Request body is too large.");
  }
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    throw new Error("Request body must be valid JSON.");
  }
}

async function githubAccount(token) {
  const account = await ghJson(["api", "user"], { token, timeout: 20_000 });
  return {
    login: account.login,
    name: account.name || null,
    avatarUrl: account.avatar_url || null,
    url: account.html_url || null
  };
}

function githubAuthError(error) {
  const message = error instanceof Error ? error.message : "GitHub authentication failed.";
  if (/401|bad credentials|authentication/i.test(message)) return "GitHub rejected that token. Check that it is active and paste it again.";
  return "GitHub could not verify that token. Check the token and network connection, then try again.";
}

async function deliverAcknowledgementConfirmation(item, acknowledgement) {
  const [webhook, telegram, gmail, recipients, schedule] = await Promise.all([
    readStoredGoogleChatWebhook().catch(() => null),
    readStoredTelegramConfig().catch(() => null),
    readStoredGmailConfig().catch(() => null),
    listGoogleChatRecipients(item.org).catch(() => []),
    loadDeliveryScheduleFromMariaDb(item.org).catch(() => null)
  ]);
  const recipient = recipients.find((entry) => entry.enabled
    && String(entry.githubLogin).toLowerCase() === String(item.githubLogin).toLowerCase());
  const timezone = schedule?.timezone || defaultDeliverySchedule.timezone;
  const operations = [];
  if (webhook) operations.push({
    channel: "google-chat",
    promise: postGoogleChatMessage({
      webhook,
      text: buildGoogleChatAcknowledgementConfirmation(item, acknowledgement, {
        chatUserId: recipient?.chatUserId || "",
        timezone
      }),
      threadKey: item.threadKey || undefined,
      reply: Boolean(item.threadKey)
    })
  });
  if (telegram) {
    const message = buildTelegramAcknowledgementConfirmation(item, acknowledgement, {
      telegramUsername: recipient?.telegramUsername || "",
      timezone
    });
    operations.push({
      channel: "telegram",
      promise: sendTelegramMessage(telegram, message.text, { replyMarkup: message.replyMarkup })
    });
  }
  if (gmail) operations.push({
    channel: "gmail",
    promise: sendGmailMessage(gmail, buildGmailAcknowledgementConfirmation(item, acknowledgement, { timezone }))
  });
  const results = await Promise.allSettled(operations.map((entry) => entry.promise));
  return {
    attempted: operations.length,
    delivered: results.filter((result) => result.status === "fulfilled").length,
    failed: results.filter((result) => result.status === "rejected").length,
    channels: operations.map((entry, index) => ({
      channel: entry.channel,
      status: results[index].status === "fulfilled" ? "delivered" : "failed"
    }))
  };
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);

  if (url.pathname === "/api/health") {
    const database = await checkMariaDb();
    const healthy = !mariaDbRequired() || database.connected;
    return json(response, healthy ? 200 : 503, { status: healthy ? "ok" : "degraded", database });
  }

  if (url.pathname === "/api/policy") {
    return json(response, 200, publicPolicy(activePolicy));
  }

  if (url.pathname === "/api/reminders/acknowledge") {
    if (!["GET", "POST"].includes(request.method)) return json(response, 405, { error: "Method not allowed." });
    try {
      const token = request.method === "GET"
        ? String(url.searchParams.get("token") || "")
        : String((await readJsonBody(request, 4096)).token || "");
      const secret = await loadAcknowledgementSecret();
      const item = verifyAcknowledgementToken(token, secret);
      const existing = await loadPriorityReminderAcknowledgement(item.org, item.actionKey);
      if (request.method === "GET") {
        return json(response, 200, {
          valid: true,
          item: {
            org: item.org,
            githubLogin: item.githubLogin,
            repository: item.repository,
            kind: item.kind,
            number: item.number,
            title: item.title
          },
          acknowledgement: existing,
          active: Boolean(existing && Date.parse(existing.snoozedUntil) > Date.now()),
          snoozeHours: acknowledgementHours
        });
      }
      const acknowledgement = await acknowledgePriorityReminder(item, { hours: acknowledgementHours });
      let notification = { attempted: 0, delivered: 0, failed: 0, channels: [] };
      if (acknowledgement.newlyAcknowledged) {
        try {
          notification = await deliverAcknowledgementConfirmation(item, acknowledgement);
        } catch {
          notification = { attempted: 0, delivered: 0, failed: 1, channels: [] };
        }
      }
      return json(response, 200, {
        acknowledged: true,
        item: {
          org: item.org,
          githubLogin: item.githubLogin,
          repository: item.repository,
          kind: item.kind,
          number: item.number,
          title: item.title
        },
        acknowledgement,
        notification,
        snoozeHours: acknowledgementHours
      });
    } catch (error) {
      return json(response, 400, { error: error instanceof Error ? error.message : "Unable to acknowledge this reminder." });
    }
  }

  if (url.pathname === "/api/admin/session") {
    try {
      if (request.method === "GET") {
        const session = await getAdminSession(adminSessionToken(request));
        return json(response, 200, { ...session, deliverySettingsAdminRequired });
      }
      if (request.method === "POST") {
        if (!adminAttemptAllowed(request)) return json(response, 429, { error: "Too many administrator login attempts. Try again in 15 minutes." });
        const body = await readJsonBody(request, 4096);
        const session = await loginAdmin(body);
        clearAdminFailures(request);
        return json(response, 200, { configured: true, authenticated: true, username: session.username }, {
          "Set-Cookie": adminCookie(request, session.token, session.maxAgeSeconds)
        });
      }
      if (request.method === "DELETE") {
        await logoutAdmin(adminSessionToken(request));
        return json(response, 200, { configured: true, authenticated: false, username: null }, {
          "Set-Cookie": clearAdminCookie(request)
        });
      }
      return json(response, 405, { error: "Method not allowed." });
    } catch (error) {
      if (request.method === "POST") recordAdminFailure(request);
      return json(response, 401, { error: error instanceof Error ? error.message : "Administrator authentication failed." });
    }
  }

  if (url.pathname === "/api/admin/setup") {
    if (request.method !== "POST") return json(response, 405, { error: "Method not allowed." });
    try {
      if (!adminAttemptAllowed(request)) return json(response, 429, { error: "Too many administrator setup attempts. Try again in 15 minutes." });
      const status = await getAdminSession("");
      if (status.configured) return json(response, 409, { error: "Administrator setup is already complete." });
      const body = await readJsonBody(request, 4096);
      const configuredGithubToken = await resolveGithubToken();
      if (!configuredGithubToken || !secretMatches(body.githubToken, configuredGithubToken)) {
        recordAdminFailure(request);
        return json(response, 403, { error: "The current GitHub token is required to create the first administrator." });
      }
      if (body.password !== body.confirmPassword) {
        recordAdminFailure(request);
        return json(response, 400, { error: "Admin passwords do not match." });
      }
      const session = await setupAdmin(body);
      clearAdminFailures(request);
      return json(response, 201, { configured: true, authenticated: true, username: session.username }, {
        "Set-Cookie": adminCookie(request, session.token, session.maxAgeSeconds)
      });
    } catch (error) {
      recordAdminFailure(request);
      return json(response, 400, { error: error instanceof Error ? error.message : "Unable to create the administrator." });
    }
  }

  if (url.pathname === "/api/github-auth") {
    if (!["GET", "PUT", "DELETE"].includes(request.method)) return json(response, 405, { error: "Method not allowed." });
    if (!await requireAdmin(request, response)) return;

    if (request.method === "GET") {
      try {
        const stored = await storedGithubCredentialStatus();
        const token = await resolveGithubToken();
        if (!token) return json(response, 200, { configured: false, valid: false, source: null, account: null, updatedAt: null });
        try {
          const account = await githubAccount(token);
          return json(response, 200, {
            configured: true,
            valid: true,
            source: stored.configured ? "dashboard" : "environment",
            removable: stored.configured,
            account,
            updatedAt: stored.updatedAt
          });
        } catch (error) {
          return json(response, 200, {
            configured: true,
            valid: false,
            source: stored.configured ? "dashboard" : "environment",
            removable: stored.configured,
            account: null,
            updatedAt: stored.updatedAt,
            error: githubAuthError(error)
          });
        }
      } catch (error) {
        return json(response, 500, { error: "Unable to read GitHub authentication status." });
      }
    }

    if (request.method === "PUT") {
      try {
        const body = await readJsonBody(request, 2048);
        const token = String(body.token || "").trim();
        const account = await githubAccount(token);
        if (body.org) {
          const organization = normalizeOrganization(body.org);
          await ghJson(["api", `orgs/${organization}`], { token, timeout: 20_000 });
        }
        const saved = await saveStoredGithubToken(token);
        return json(response, 200, {
          configured: true,
          valid: true,
          source: "dashboard",
          removable: true,
          account,
          updatedAt: saved.updatedAt
        });
      } catch (error) {
        return json(response, 400, { error: githubAuthError(error) });
      }
    }

    if (request.method === "DELETE") {
      try {
        await removeStoredGithubToken();
        const environmentConfigured = Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN);
        return json(response, 200, {
          configured: environmentConfigured,
          valid: environmentConfigured,
          source: environmentConfigured ? "environment" : null,
          removable: false,
          account: null,
          updatedAt: null
        });
      } catch (error) {
        return json(response, 500, { error: "Unable to remove the dashboard GitHub token." });
      }
    }
  }

  if (url.pathname === "/api/snapshot/latest") {
    try {
      const snapshot = await loadLatestSnapshot({
        org: url.searchParams.get("org")?.trim() || "",
        dataDirectory
      });
      if (!snapshot) return json(response, 404, { error: "No collected snapshot found." });
      return sendReport(request, response, snapshot, "snapshot");
    } catch (error) {
      return json(response, 500, {
        error: error instanceof Error ? error.message : "Unable to load the collected snapshot."
      });
    }
  }

  if (url.pathname === "/api/test-health/latest") {
    try {
      const report = await loadLatestTestHealth({ org: url.searchParams.get("org")?.trim() || "", dataDirectory });
      if (!report) return json(response, 404, { error: "No collected test-health report found." });
      return sendReport(request, response, report, "test-health");
    } catch (error) {
      return json(response, 500, {
        error: error instanceof Error ? error.message : "Unable to load the test-health report."
      });
    }
  }

  if (url.pathname === "/api/test-health/audit") {
    let org;
    try {
      org = normalizeOrganization(url.searchParams.get("org")?.trim() || process.env.GITHUB_ORG || "");
    } catch (error) {
      return json(response, 400, { error: error.message });
    }
    if (request.method === "GET") {
      try {
        return json(response, 200, await loadTestHealthAuditStatus(org));
      } catch (error) {
        return json(response, 500, { error: error instanceof Error ? error.message : "Unable to load test-health audit status." });
      }
    }
    if (request.method === "POST") {
      if (!await requireAdmin(request, response)) return;
      try {
        const queued = await queueTestHealthAudit(org, { source: "manual" });
        return json(response, queued.queued ? 202 : 200, { org, ...queued });
      } catch (error) {
        return json(response, 500, { error: error instanceof Error ? error.message : "Unable to queue the test-health audit." });
      }
    }
    return json(response, 405, { error: "Method not allowed." });
  }

  if (url.pathname === "/api/test-health/audit/schedule") {
    if (request.method !== "PUT") return json(response, 405, { error: "Method not allowed." });
    if (!await requireAdmin(request, response)) return;
    try {
      const org = normalizeOrganization(url.searchParams.get("org")?.trim() || process.env.GITHUB_ORG || "");
      const schedule = validateTestHealthAuditSchedule(await readJsonBody(request));
      await saveTestHealthAuditSchedule(org, schedule);
      return json(response, 200, { org, schedule });
    } catch (error) {
      return json(response, 400, { error: error instanceof Error ? error.message : "Unable to save the test-health audit schedule." });
    }
  }

  if (url.pathname === "/api/container-security/latest") {
    if (request.method !== "GET") return json(response, 405, { error: "Method not allowed." });
    try {
      const org = normalizeOrganization(url.searchParams.get("org")?.trim() || process.env.GITHUB_ORG || "");
      const report = await loadLatestContainerSecurityReport(org);
      if (!report) return json(response, 404, { error: "No completed container-security scan found." });
      return sendReport(request, response, report, "container-security");
    } catch (error) {
      return json(response, 500, { error: error instanceof Error ? error.message : "Unable to load container-security results." });
    }
  }

  if (url.pathname === "/api/container-security/scan") {
    let org;
    try { org = normalizeOrganization(url.searchParams.get("org")?.trim() || process.env.GITHUB_ORG || ""); }
    catch (error) { return json(response, 400, { error: error.message }); }
    if (request.method === "GET") {
      try { return json(response, 200, await loadContainerScanStatus(org)); }
      catch (error) { return json(response, 500, { error: error instanceof Error ? error.message : "Unable to load container scan status." }); }
    }
    if (request.method === "POST") {
      if (!await requireAdmin(request, response)) return;
      try {
        const body = request.headers["content-type"]?.includes("application/json") ? await readJsonBody(request) : {};
        const queued = await queueContainerScan(org, { source: "manual", packageName: body.packageName });
        return json(response, queued.queued ? 202 : 200, { org, ...queued });
      } catch (error) {
        return json(response, 400, { error: error instanceof Error ? error.message : "Unable to queue container scan." });
      }
    }
    return json(response, 405, { error: "Method not allowed." });
  }

  if (url.pathname === "/api/container-security/scan/schedule") {
    if (request.method !== "PUT") return json(response, 405, { error: "Method not allowed." });
    if (!await requireAdmin(request, response)) return;
    try {
      const org = normalizeOrganization(url.searchParams.get("org")?.trim() || process.env.GITHUB_ORG || "");
      const schedule = validateContainerScanSchedule(await readJsonBody(request));
      await saveContainerScanSchedule(org, schedule);
      return json(response, 200, { org, schedule });
    } catch (error) {
      return json(response, 400, { error: error instanceof Error ? error.message : "Unable to save container scan schedule." });
    }
  }

  if (url.pathname === "/api/ci-inventory/latest") {
    try {
      const report = await loadLatestCiInventory({ org: url.searchParams.get("org")?.trim() || "", dataDirectory });
      if (!report) return json(response, 404, { error: "No collected CI workflow inventory found." });
      return json(response, 200, report);
    } catch (error) {
      return json(response, 500, {
        error: error instanceof Error ? error.message : "Unable to load the CI workflow inventory."
      });
    }
  }

  if (url.pathname === "/api/organizations") {
    if (request.method !== "GET") return json(response, 405, { error: "Method not allowed." });
    try {
      const fallback = process.env.GITHUB_ORG ? [process.env.GITHUB_ORG] : [];
      const fileOrganizations = await loadOrganizationRegistry(organizationRegistryPath, fallback);
      let databaseOrganizations = [];
      try {
        databaseOrganizations = await listOrganizationsFromMariaDb();
      } catch (error) {
        console.warn(`[storage] MariaDB organization read failed: ${error.message}`);
      }
      const organizations = [...new Set([...fileOrganizations, ...databaseOrganizations])].sort((a, b) => a.localeCompare(b));
      return json(response, 200, { organizations });
    } catch (error) {
      return json(response, 500, { error: error instanceof Error ? error.message : "Unable to load organizations." });
    }
  }

  if (url.pathname === "/api/schedule") {
    const scheduleOrg = url.searchParams.get("org")?.trim() || process.env.GITHUB_ORG || "";
    if (request.method === "GET") {
      try {
        const databaseSchedule = await loadDeliveryScheduleFromMariaDb(scheduleOrg);
        if (databaseSchedule) return json(response, 200, databaseSchedule);
        const stored = await readJsonFile(deliverySchedulePath);
        if (!stored) return json(response, 200, defaultDeliverySchedule);
        const schedule = validateDeliverySchedule(stored);
        return json(response, 200, { ...schedule, updatedAt: stored.updatedAt || null });
      } catch (error) {
        return json(response, 500, { error: error instanceof Error ? error.message : "Unable to load delivery schedule." });
      }
    }
    if (request.method === "PUT") {
      try {
        if (!await requireAdmin(request, response)) return;
        const schedule = validateDeliverySchedule(await readJsonBody(request));
        if (schedule.deliveryArmed || schedule.priorityRemindersEnabled) {
          const [chatWebhook, telegram, gmail] = await Promise.all([
            readStoredGoogleChatWebhook(), readStoredTelegramConfig(), readStoredGmailConfig()
          ]);
          if (!chatWebhook && !telegram && !gmail) {
            return json(response, 409, { error: "Configure Google Chat, Telegram, or Gmail before enabling delivery or priority reminders." });
          }
        }
        await saveDeliveryScheduleToMariaDb(scheduleOrg, schedule);
        await writeJsonAtomic(deliverySchedulePath, schedule);
        return json(response, 200, schedule);
      } catch (error) {
        return json(response, 400, { error: error instanceof Error ? error.message : "Unable to save delivery schedule." });
      }
    }
    return json(response, 405, { error: "Method not allowed." });
  }

  if (url.pathname === "/api/google-chat") {
    if (!["GET", "PUT", "DELETE"].includes(request.method)) return json(response, 405, { error: "Method not allowed." });
    if (!await requireDeliverySettingsAdmin(request, response)) return;
    const org = normalizeOrganization(url.searchParams.get("org")?.trim() || process.env.GITHUB_ORG || "");
    try {
      if (request.method === "GET") {
        const [webhook, recipients, deliveries] = await Promise.all([
          storedGoogleChatWebhookStatus(),
          listGoogleChatRecipients(org),
          listGoogleChatDeliveries(org, 10)
        ]);
        return json(response, 200, { org, webhook, recipients, deliveries });
      }
      if (request.method === "PUT") {
        const body = await readJsonBody(request, 8192);
        const webhook = await saveStoredGoogleChatWebhook(body.webhookUrl);
        return json(response, 200, { org, webhook });
      }
      await removeStoredGoogleChatWebhook();
      const existing = await loadDeliveryScheduleFromMariaDb(org);
      const [telegram, gmail] = await Promise.all([readStoredTelegramConfig(), readStoredGmailConfig()]);
      if (!telegram && !gmail && (existing?.deliveryArmed || existing?.priorityRemindersEnabled)) {
        const schedule = validateDeliverySchedule({ ...existing, deliveryArmed: false, priorityRemindersEnabled: false });
        await saveDeliveryScheduleToMariaDb(org, schedule);
        await writeJsonAtomic(deliverySchedulePath, schedule);
      }
      return json(response, 200, { org, webhook: { configured: false, updatedAt: null } });
    } catch (error) {
      return json(response, 400, { error: error instanceof Error ? error.message : "Unable to update Google Chat delivery." });
    }
  }

  if (url.pathname === "/api/google-chat/recipients") {
    if (request.method !== "PUT") return json(response, 405, { error: "Method not allowed." });
    if (!await requireDeliverySettingsAdmin(request, response)) return;
    try {
      const body = await readJsonBody(request, 128 * 1024);
      const org = normalizeOrganization(body.org || process.env.GITHUB_ORG || "");
      const recipients = await saveGoogleChatRecipients(org, body.recipients);
      return json(response, 200, { org, recipients });
    } catch (error) {
      return json(response, 400, { error: error instanceof Error ? error.message : "Unable to save Google Chat recipients." });
    }
  }

  if (url.pathname === "/api/google-chat/test") {
    if (request.method !== "POST") return json(response, 405, { error: "Method not allowed." });
    if (!await requireDeliverySettingsAdmin(request, response)) return;
    try {
      const body = await readJsonBody(request, 4096);
      const org = normalizeOrganization(body.org || process.env.GITHUB_ORG || "");
      const webhook = await readStoredGoogleChatWebhook();
      if (!webhook) return json(response, 409, { error: "Save a Google Chat webhook before sending a test." });
      const result = await postGoogleChatMessage({
        webhook,
        threadKey: `backlog-atlas-test-${Date.now()}`,
        text: `*Backlog Atlas connection test*\nOrganization: *${org}*\nThe webhook is connected. Scheduled delivery remains ${body.deliveryArmed ? "armed" : "under administrator control"}.`
      });
      return json(response, 200, { delivered: true, messageName: result.name || null });
    } catch (error) {
      return json(response, 502, { error: error instanceof Error ? error.message : "Google Chat test delivery failed." });
    }
  }

  if (url.pathname === "/api/google-chat/overall") {
    if (request.method !== "POST") return json(response, 405, { error: "Method not allowed." });
    if (!await requireDeliverySettingsAdmin(request, response)) return;
    try {
      const body = await readJsonBody(request, 4096);
      const org = normalizeOrganization(body.org || process.env.GITHUB_ORG || "");
      const webhook = await readStoredGoogleChatWebhook();
      if (!webhook) return json(response, 409, { error: "Save a Google Chat webhook before sending the overall report." });
      const [backlog, testHealth] = await Promise.all([
        loadLatestSnapshot({ org, dataDirectory }),
        loadLatestTestHealth({ org, dataDirectory })
      ]);
      if (!backlog) return json(response, 404, { error: `No collected backlog snapshot is available for ${org}.` });
      const schedule = await loadDeliveryScheduleFromMariaDb(org);
      const timezone = schedule?.timezone || defaultDeliverySchedule.timezone;
      const threadKey = `backlog-atlas-overall-${org.toLowerCase().replace(/[^a-z0-9-]/g, "-")}-${Date.now()}`.slice(0, 128);
      const result = await postGoogleChatMessage({
        webhook,
        threadKey,
        text: buildGoogleChatRootMessage(backlog, testHealth, { includesPersonReplies: false, dashboardUrl, timezone })
      });
      let leaderboard;
      try {
        leaderboard = await postGoogleChatMessage({
          webhook,
          threadKey,
          reply: true,
          text: buildGoogleChatLeaderboardMessage(backlog)
        });
      } catch (error) {
        return json(response, 207, {
          delivered: true,
          leaderboardDelivered: false,
          org,
          snapshotGeneratedAt: backlog.generatedAt,
          testHealthGeneratedAt: testHealth?.generatedAt || null,
          messageName: result.name || null,
          error: error instanceof Error ? error.message : "The overall report was delivered, but its leaderboard reply failed."
        });
      }
      return json(response, 200, {
        delivered: true,
        leaderboardDelivered: true,
        org,
        snapshotGeneratedAt: backlog.generatedAt,
        testHealthGeneratedAt: testHealth?.generatedAt || null,
        messageName: result.name || null,
        leaderboardMessageName: leaderboard.name || null
      });
    } catch (error) {
      return json(response, 502, { error: error instanceof Error ? error.message : "Google Chat overall report delivery failed." });
    }
  }

  if (url.pathname === "/api/telegram") {
    if (!["GET", "PUT", "DELETE"].includes(request.method)) return json(response, 405, { error: "Method not allowed." });
    if (!await requireDeliverySettingsAdmin(request, response)) return;
    const org = normalizeOrganization(url.searchParams.get("org")?.trim() || process.env.GITHUB_ORG || "");
    try {
      if (request.method === "GET") return json(response, 200, { org, ...await storedTelegramStatus() });
      if (request.method === "PUT") {
        const body = await readJsonBody(request, 8192);
        const verified = await verifyTelegramConfig(body);
        const status = await saveStoredTelegramConfig(verified.config);
        return json(response, 200, { org, ...status, bot: verified.bot, chat: verified.chat });
      }
      await removeStoredTelegramConfig();
      const existing = await loadDeliveryScheduleFromMariaDb(org);
      const [chatWebhook, gmail] = await Promise.all([readStoredGoogleChatWebhook(), readStoredGmailConfig()]);
      if (!chatWebhook && !gmail && (existing?.deliveryArmed || existing?.priorityRemindersEnabled)) {
        const schedule = validateDeliverySchedule({ ...existing, deliveryArmed: false, priorityRemindersEnabled: false });
        await saveDeliveryScheduleToMariaDb(org, schedule);
        await writeJsonAtomic(deliverySchedulePath, schedule);
      }
      return json(response, 200, { org, configured: false, chatId: null, botUsername: null, chatTitle: null, updatedAt: null });
    } catch (error) {
      return json(response, 400, { error: error instanceof Error ? error.message : "Unable to update Telegram configuration." });
    }
  }

  if (url.pathname === "/api/telegram/test") {
    if (request.method !== "POST") return json(response, 405, { error: "Method not allowed." });
    if (!await requireDeliverySettingsAdmin(request, response)) return;
    try {
      const body = await readJsonBody(request, 4096);
      const org = normalizeOrganization(body.org || process.env.GITHUB_ORG || "");
      const config = await readStoredTelegramConfig();
      if (!config) return json(response, 409, { error: "Save and verify the Telegram bot first." });
      const result = await sendTelegramMessage(config, [
        "🤖 <b>Backlog Atlas connection test</b>",
        `Organization: <b>${org}</b>`,
        "Telegram is connected. This test did not change the notification schedule."
      ].join("\n"));
      return json(response, 200, { delivered: true, org, messageId: result.message_id || null });
    } catch (error) {
      return json(response, 502, { error: error instanceof Error ? error.message : "Telegram test delivery failed." });
    }
  }

  if (url.pathname === "/api/telegram/overall") {
    if (request.method !== "POST") return json(response, 405, { error: "Method not allowed." });
    if (!await requireDeliverySettingsAdmin(request, response)) return;
    try {
      const body = await readJsonBody(request, 4096);
      const org = normalizeOrganization(body.org || process.env.GITHUB_ORG || "");
      const config = await readStoredTelegramConfig();
      if (!config) return json(response, 409, { error: "Save and verify the Telegram bot first." });
      const [backlog, testHealth, schedule, recipients] = await Promise.all([
        loadLatestSnapshot({ org, dataDirectory }),
        loadLatestTestHealth({ org, dataDirectory }),
        loadDeliveryScheduleFromMariaDb(org),
        listGoogleChatRecipients(org)
      ]);
      if (!backlog) return json(response, 404, { error: `No collected backlog snapshot is available for ${org}.` });
      const message = buildTelegramOverallMessage(backlog, testHealth, {
        dashboardUrl,
        timezone: schedule?.timezone || defaultDeliverySchedule.timezone,
        recipients
      });
      const result = await sendTelegramMessage(config, message.text, { replyMarkup: message.replyMarkup });
      return json(response, 200, {
        delivered: true,
        org,
        messageId: result.message_id || null,
        snapshotGeneratedAt: backlog.generatedAt,
        testHealthGeneratedAt: testHealth?.generatedAt || null
      });
    } catch (error) {
      return json(response, 502, { error: error instanceof Error ? error.message : "Telegram overall report delivery failed." });
    }
  }

  if (url.pathname === "/api/gmail") {
    if (!["GET", "PUT", "DELETE"].includes(request.method)) return json(response, 405, { error: "Method not allowed." });
    if (!await requireDeliverySettingsAdmin(request, response)) return;
    const org = normalizeOrganization(url.searchParams.get("org")?.trim() || process.env.GITHUB_ORG || "");
    try {
      if (request.method === "GET") return json(response, 200, { org, ...await storedGmailStatus() });
      if (request.method === "PUT") {
        const body = await readJsonBody(request, 8192);
        const verified = await verifyGmailConfig(body);
        const status = await saveStoredGmailConfig(verified);
        return json(response, 200, { org, ...status });
      }
      await removeStoredGmailConfig();
      const existing = await loadDeliveryScheduleFromMariaDb(org);
      const [chatWebhook, telegram] = await Promise.all([readStoredGoogleChatWebhook(), readStoredTelegramConfig()]);
      if (!chatWebhook && !telegram && (existing?.deliveryArmed || existing?.priorityRemindersEnabled)) {
        const schedule = validateDeliverySchedule({ ...existing, deliveryArmed: false, priorityRemindersEnabled: false });
        await saveDeliveryScheduleToMariaDb(org, schedule);
        await writeJsonAtomic(deliverySchedulePath, schedule);
      }
      return json(response, 200, { org, configured: false, senderEmail: null, recipientEmail: null, updatedAt: null });
    } catch (error) {
      return json(response, 400, { error: error instanceof Error ? error.message : "Unable to update Gmail configuration." });
    }
  }

  if (url.pathname === "/api/gmail/test") {
    if (request.method !== "POST") return json(response, 405, { error: "Method not allowed." });
    if (!await requireDeliverySettingsAdmin(request, response)) return;
    try {
      const body = await readJsonBody(request, 4096);
      const org = normalizeOrganization(body.org || process.env.GITHUB_ORG || "");
      const config = await readStoredGmailConfig();
      if (!config) return json(response, 409, { error: "Save and verify the Gmail account first." });
      const result = await sendGmailMessage(config, {
        subject: `[Backlog Atlas] Gmail connection test · ${org}`,
        text: `Backlog Atlas Gmail connection test\nOrganization: ${org}\nGmail is connected. This test did not change the notification schedule.`,
        html: `<div style="font-family:Arial,sans-serif;max-width:620px"><h2>📨 Backlog Atlas connection test</h2><p>Organization: <b>${org}</b></p><p>Gmail is connected. This test did not change the notification schedule.</p></div>`
      });
      return json(response, 200, { delivered: true, org, messageId: result.messageId || null, recipientEmail: config.recipientEmail });
    } catch (error) {
      return json(response, 502, { error: error instanceof Error ? error.message : "Gmail test delivery failed." });
    }
  }

  if (url.pathname === "/api/gmail/overall") {
    if (request.method !== "POST") return json(response, 405, { error: "Method not allowed." });
    if (!await requireDeliverySettingsAdmin(request, response)) return;
    try {
      const body = await readJsonBody(request, 4096);
      const org = normalizeOrganization(body.org || process.env.GITHUB_ORG || "");
      const config = await readStoredGmailConfig();
      if (!config) return json(response, 409, { error: "Save and verify the Gmail account first." });
      const [backlog, testHealth, schedule] = await Promise.all([
        loadLatestSnapshot({ org, dataDirectory }),
        loadLatestTestHealth({ org, dataDirectory }),
        loadDeliveryScheduleFromMariaDb(org)
      ]);
      if (!backlog) return json(response, 404, { error: `No collected backlog snapshot is available for ${org}.` });
      const result = await sendGmailMessage(config, buildGmailOverallMessage(backlog, testHealth, {
        dashboardUrl, timezone: schedule?.timezone || defaultDeliverySchedule.timezone
      }));
      return json(response, 200, {
        delivered: true, org, messageId: result.messageId || null, recipientEmail: config.recipientEmail,
        snapshotGeneratedAt: backlog.generatedAt, testHealthGeneratedAt: testHealth?.generatedAt || null
      });
    } catch (error) {
      return json(response, 502, { error: error instanceof Error ? error.message : "Gmail overall report delivery failed." });
    }
  }

  if (url.pathname === "/api/backlog/refresh/status") {
    if (request.method !== "GET") return json(response, 405, { error: "Method not allowed." });
    try {
      const status = await readJsonFile(refreshStatusPath);
      if (!status) return json(response, 404, { error: "The backlog refresh worker has not reported status yet." });
      return json(response, 200, status);
    } catch (error) {
      return json(response, 500, { error: error instanceof Error ? error.message : "Unable to read refresh status." });
    }
  }

  if (url.pathname === "/api/backlog/refresh") {
    if (request.method !== "POST") return json(response, 405, { error: "Method not allowed." });
    try {
      const body = await readJsonBody(request);
      const [status, pending] = await Promise.all([
        readJsonFile(refreshStatusPath),
        readJsonFile(refreshRequestPath)
      ]);
      const organization = normalizeOrganization(body.org || process.env.GITHUB_ORG || status?.org || "");
      const fallback = process.env.GITHUB_ORG ? [process.env.GITHUB_ORG] : [];
      const organizations = await loadOrganizationRegistry(organizationRegistryPath, fallback);
      const existingOrganization = organizations.some((entry) => entry.toLowerCase() === organization.toLowerCase());
      if (!existingOrganization && !await requireAdmin(request, response)) return;
      const baselineCompletedAt = status?.lastCompletedAt || null;

      if (status?.state === "running" && status.org === organization) {
        return json(response, 202, {
          accepted: true,
          alreadyRunning: true,
          requestId: status.activeRequestId || null,
          org: organization,
          organizations,
          baselineCompletedAt,
          message: "A backlog collection is already running."
        });
      }

      if (pending?.requestId && pending.requestId !== status?.lastRequestId && pending.org === organization) {
        return json(response, 202, {
          accepted: true,
          alreadyPending: true,
          requestId: pending.requestId,
          org: organization,
          organizations,
          baselineCompletedAt,
          message: "A backlog refresh is already queued."
        });
      }

      if (pending?.requestId && pending.requestId !== status?.lastRequestId) {
        return json(response, 409, {
          error: `@${pending.org} is already queued. Wait for it to start, then add @${organization}.`
        });
      }

      const refreshRequest = {
        requestId: randomUUID(),
        requestedAt: new Date().toISOString(),
        org: organization
      };
      await writeJsonAtomic(refreshRequestPath, refreshRequest);
      return json(response, 202, {
        accepted: true,
        requestId: refreshRequest.requestId,
        org: organization,
        organizations,
        baselineCompletedAt,
        message: "Backlog refresh queued."
      });
    } catch (error) {
      return json(response, 500, { error: error instanceof Error ? error.message : "Unable to queue backlog refresh." });
    }
  }

  if (url.pathname === "/api/backlog") {
    try {
      const org = url.searchParams.get("org")?.trim() || "";
      const staleDays = Number(url.searchParams.get("staleDays") || activePolicy.severity.warn.minimumAgeDays);
      const data = await collectBacklog({ org, staleDays });
      data.people = await summarizePeople(data.people);
      return json(response, 200, data);
    } catch (error) {
      return json(response, 502, {
        error: error instanceof Error ? error.message : "Unable to load GitHub backlog."
      });
    }
  }

  const requested = url.pathname === "/" ? "index.html" : url.pathname === "/acknowledge" ? "acknowledge.html" : url.pathname.slice(1);
  const safePath = normalize(requested).replace(/^(\.\.(\/|\\|$))+/, "");
  const filePath = join(root, safePath);

  if (!filePath.startsWith(root)) {
    response.writeHead(403);
    return response.end("Forbidden");
  }

  try {
    const details = await stat(filePath);
    const etag = `W/"${details.size.toString(16)}-${Math.trunc(details.mtimeMs).toString(16)}"`;
    const headers = {
      "Content-Type": contentTypes[extname(filePath)] || "application/octet-stream",
      "Cache-Control": "no-cache",
      ETag: etag
    };
    if (request.headers["if-none-match"] === etag) {
      response.writeHead(304, headers);
      return response.end();
    }
    const body = await readFile(filePath);
    response.writeHead(200, headers);
    response.end(body);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
  }
});

server.listen(port, () => {
  console.log(`Backlog Atlas is running at http://localhost:${port}`);
});

async function shutdown(signal) {
  console.log(`Backlog Atlas is stopping on ${signal}`);
  server.close(async () => {
    await closeMariaDbPool();
    process.exit(0);
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
