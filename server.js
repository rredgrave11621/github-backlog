import { createServer } from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { activePolicy, collectBacklog } from "./lib/github-backlog.js";
import { readCookie, readJsonBody, sendJson as json, withRequestErrorBoundary } from "./lib/http-request.js";
import { ghJson } from "./lib/gh-client.js";
import {
  listConfiguredGithubOrganizations,
  migrateLegacyGithubToken,
  normalizeGithubToken,
  readStoredGithubToken,
  removeStoredGithubToken,
  saveStoredGithubToken,
  storedGithubCredentialStatus
} from "./lib/github-credentials.js";
import { getAdminSession, loginAdmin, logoutAdmin, setupAdmin } from "./lib/admin-auth.js";
import { ensureAdminSetupKey, readAdminSetupKey } from "./lib/admin-setup-key.js";
import { summarizePeople } from "./lib/summaries.js";
import { loadLatestSnapshot, loadSnapshotHistory } from "./lib/snapshot-store.js";
import { buildBacklogCalendar, calendarQueryWindow, validateCalendarRequest } from "./lib/backlog-calendar.js";
import { answerCatlasQuestion, catlasQuestionLimit, classifyCatlasQuestion } from "./lib/catlas.js";
import { buildPersonHistory, personHistoryQueryWindow } from "./lib/person-history.js";
import { publicPolicy } from "./lib/policy.js";
import { loadLatestTestHealth } from "./lib/repo-test-health-store.js";
import {
  loadTestHealthAuditStatus,
  queueTestHealthAudit,
  saveTestHealthAuditSchedule,
  validateTestHealthAuditSchedule
} from "./lib/repository-audit-schedule.js";
import {
  loadContainerPackageFindings,
  loadContainerScanStatus,
  loadLatestContainerSecurityReport,
  normalizeContainerPackageName,
  queueContainerScan,
  saveContainerScanSchedule,
  validateContainerScanSchedule
} from "./lib/container-security-store.js";
import { loadLatestCiInventory } from "./lib/ci-inventory-store.js";
import {
  excludeRemovedOrganizations,
  isOrganizationRemoved,
  loadOrganizationRegistry,
  markOrganizationRemoved,
  mergeOrganizations,
  normalizeOrganization,
  restoreRemovedOrganization
} from "./lib/organization-registry.js";
import { defaultDeliverySchedule, validateDeliverySchedule } from "./lib/delivery-schedule.js";
import { checkMariaDb, closeMariaDbPool, mariaDbConfigured, mariaDbRequired } from "./lib/mariadb.js";
import {
  buildGoogleChatAcknowledgementConfirmation,
  buildGoogleChatLeaderboardMessage,
  buildGoogleChatRootMessage,
  postGoogleChatMessage,
  readStoredGoogleChatWebhook,
  removeStoredGoogleChatWebhook,
  saveStoredGoogleChatWebhook,
  storedGoogleChatWebhookStatus
} from "./lib/google-chat-webhook.js";
import {
  listGoogleChatDeliveries,
  listGoogleChatRecipients,
  listMemberTeamPreferences,
  saveGoogleChatRecipients
} from "./lib/google-chat-delivery-store.js";
import { applyMemberTeamPreferences } from "./lib/member-teams.js";
import {
  buildGmailManagerSummaryMessage,
  buildGmailPersonBacklogMessage,
  readStoredGmailConfig,
  removeStoredGmailConfig,
  resolveGmailConfigUpdate,
  saveStoredGmailConfig,
  sendGmailMessage,
  selectHighestBacklogPerson,
  storedGmailStatus,
  verifyGmailConfig
} from "./lib/gmail.js";
import {
  loadBacklogSummaryHistoryFromMariaDb,
  loadOrganizationPersonBacklogHistoryFromMariaDb,
  loadPersonBacklogHistoryFromMariaDb,
  listOrganizationsFromMariaDb,
  loadDeliveryScheduleFromMariaDb,
  saveDeliveryScheduleToMariaDb
} from "./lib/mariadb-report-store.js";
import { buildTeamForecasts } from "./lib/team-forecasts.js";
import {
  acknowledgementHours,
  loadAcknowledgementSecret,
  verifyAcknowledgementToken
} from "./lib/reminder-acknowledgements.js";
import {
  acknowledgePriorityReminder,
  loadPriorityReminderAcknowledgement
} from "./lib/priority-reminder-store.js";

const root = fileURLToPath(new URL("./public", import.meta.url));
const port = Number(process.env.PORT || 4173);
const dataDirectory = resolve(process.env.DATA_DIR || fileURLToPath(new URL("./data", import.meta.url)));
const refreshRequestPath = resolve(dataDirectory, "backlog-refresh-request.json");
const refreshStatusPath = resolve(dataDirectory, "backlog-refresh-status.json");
const organizationRegistryPath = resolve(dataDirectory, "backlog-organizations.json");
const deliverySchedulePath = resolve(dataDirectory, "delivery-schedule.json");
const dashboardUrl = String(process.env.BACKLOG_DASHBOARD_URL || "").trim();
const adminFailures = new Map();
const organizationChanges = new Set();
let catlasBusy = false;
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
  ".svg": "image/svg+xml",
  ".webp": "image/webp"
};

function reportEtag(kind, report) {
  // The same stored snapshot now generates a different summary on read.
  const representation = kind === "snapshot" ? "snapshot-v2" : kind;
  const inventoryRevision = kind.startsWith("container-security") ? `:inventory-v1:${report?.inventoryCollectedAt || ""}` : "";
  const identity = `${representation}:${report?.org || ""}:${report?.generatedAt || ""}:${report?.teamPreferencesUpdatedAt || ""}${inventoryRevision}`;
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

function adminSessionToken(request) {
  return readCookie(request.headers.cookie, "backlog_atlas_admin");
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
  if (!session?.authenticated) {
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
  return "GitHub could not verify access to this organization. Check the organization name, token permissions, and SSO authorization.";
}

async function verifyOrganizationGithubToken(org, token) {
  const [account, repositories] = await Promise.all([
    githubAccount(token),
    ghJson(["api", "-X", "GET", `orgs/${org}/repos`, "-f", "type=all", "-f", "per_page=1"], { token, timeout: 20_000 })
  ]);
  if (!Array.isArray(repositories)) throw new Error("GitHub did not return an organization repository list.");
  return account;
}

function githubDisconnectedError(org) {
  return { error: `No GitHub token is connected for ${org}. Connect it from Home as an administrator.` };
}

async function changeOrganization(org, response, operation) {
  if (organizationChanges.has(org)) return json(response, 409, { error: "Another change for this organization is in progress." });
  organizationChanges.add(org);
  try {
    return await operation();
  } finally {
    organizationChanges.delete(org);
  }
}

async function loadSavedOrganizations() {
  const fileOrganizations = await loadOrganizationRegistry(organizationRegistryPath, await listConfiguredGithubOrganizations(dataDirectory));
  let databaseOrganizations = [];
  try {
    databaseOrganizations = await listOrganizationsFromMariaDb();
  } catch (error) {
    console.warn(`[storage] MariaDB organization read failed: ${error.message}`);
  }
  return excludeRemovedOrganizations([...fileOrganizations, ...databaseOrganizations], dataDirectory);
}

async function deliverAcknowledgementConfirmation(item, acknowledgement) {
  const [webhook, recipients, schedule] = await Promise.all([
    readStoredGoogleChatWebhook().catch(() => null),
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

async function handleRequest(request, response) {
  let url;
  try {
    url = new URL(request.url, "http://localhost");
  } catch {
    return json(response, 400, { error: "Invalid request URL." });
  }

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
        if (!session) return json(response, 503, { error: "MariaDB is required for administrator access." });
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
      if (!status) return json(response, 503, { error: "MariaDB is required to set up an administrator." });
      if (status.configured) return json(response, 409, { error: "Administrator setup is already complete." });
      const body = await readJsonBody(request, 4096);
      const expected = await readAdminSetupKey(dataDirectory);
      if (!expected || !secretMatches(body.setupKey, expected)) {
        recordAdminFailure(request);
        return json(response, 403, { error: "Enter the administrator setup key from the Docker app logs." });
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

    let org, token;
    try {
      const body = request.method === "PUT" ? await readJsonBody(request, 2048) : null;
      org = normalizeOrganization(body ? body.org : url.searchParams.get("org"));
      if (body) token = normalizeGithubToken(body.token);
    } catch (error) {
      return json(response, 400, { error: error.message });
    }

    if (request.method === "PUT") {
      return changeOrganization(org, response, async () => {
        let account;
        try {
          account = await verifyOrganizationGithubToken(org, token);
        } catch (error) {
          return json(response, 400, { error: githubAuthError(error) });
        }
        try {
          const saved = await saveStoredGithubToken(org, token, dataDirectory);
          await restoreRemovedOrganization(org, dataDirectory);
          return json(response, 200, { org, ...saved, valid: true, account });
        } catch {
          return json(response, 500, { error: "Unable to save this organization's GitHub token." });
        }
      });
    }

    if (request.method === "DELETE") {
      return changeOrganization(org, response, async () => {
        try {
          await removeStoredGithubToken(org, dataDirectory);
          return json(response, 200, { org, configured: false, valid: false, updatedAt: null });
        } catch {
          return json(response, 500, { error: "Unable to disconnect this organization's token." });
        }
      });
    }

    try {
      const stored = await storedGithubCredentialStatus(org, dataDirectory);
      if (!stored.configured) return json(response, 200, { org, ...stored, valid: false });
      const savedToken = await readStoredGithubToken(org, dataDirectory);
      if (!savedToken) return json(response, 200, { org, configured: false, valid: false, updatedAt: null });
      try {
        const account = await githubAccount(savedToken);
        return json(response, 200, { org, ...stored, valid: true, account });
      } catch (error) {
        return json(response, 200, { org, ...stored, valid: false, error: githubAuthError(error) });
      }
    } catch {
      return json(response, 500, { error: "Unable to access this organization's GitHub token." });
    }
  }

  if (url.pathname === "/api/catlas") {
    if (request.method !== "POST") return json(response, 405, { error: "Method not allowed." });
    if (request.headers["content-type"]?.split(";")[0].trim() !== "application/json") {
      return json(response, 415, { error: "Questions must be submitted as JSON." });
    }
    let org, intent;
    try {
      const { org: selectedOrg, question } = await readJsonBody(request);
      org = normalizeOrganization(selectedOrg);
      if (typeof question !== "string" || !question.trim() || question.length > catlasQuestionLimit) {
        throw new Error(`Enter a question of 1 to ${catlasQuestionLimit} characters.`);
      }
      intent = classifyCatlasQuestion(question);
    } catch (error) {
      return json(response, 400, { error: error.message });
    }
    if (catlasBusy) return json(response, 429, { error: "Catlas is already answering a question. Try again in a moment." });
    catlasBusy = true;
    try {
      if (await isOrganizationRemoved(org, dataDirectory)) return json(response, 404, { error: "This organization was removed." });
      if (intent === "unsupported") return json(response, 200, await answerCatlasQuestion({ intent }));
      const snapshot = await loadLatestSnapshot({ org, dataDirectory });
      const schedule = await loadDeliveryScheduleFromMariaDb(org) || await readJsonFile(deliverySchedulePath);
      const timeZone = schedule?.timezone || defaultDeliverySchedule.timezone;
      const result = await answerCatlasQuestion({ intent, snapshot, timeZone, loadObservations: async ({ since, until }) => {
        if (mariaDbConfigured()) return loadBacklogSummaryHistoryFromMariaDb({ org, since, until, limit: 10_000 });
        const history = await loadSnapshotHistory({ org, dataDirectory, limit: 3000 });
        return history.filter(({ generatedAt }) => {
          const timestamp = new Date(generatedAt);
          return timestamp >= since && timestamp < until;
        });
      } });
      return json(response, 200, result);
    } catch {
      return json(response, 503, { error: "Catlas couldn’t read the saved backlog data. Try again shortly." });
    } finally {
      catlasBusy = false;
    }
  }

  if (url.pathname === "/api/snapshot/latest") {
    try {
      const snapshot = await loadLatestSnapshot({
        org: url.searchParams.get("org")?.trim() || "",
        dataDirectory
      });
      if (!snapshot) return json(response, 404, { error: "No collected snapshot found." });
      const preferences = await listMemberTeamPreferences(snapshot.org).catch(() => []);
      return sendReport(request, response, applyMemberTeamPreferences(snapshot, preferences), "snapshot");
    } catch (error) {
      return json(response, 500, {
        error: error instanceof Error ? error.message : "Unable to load the collected snapshot."
      });
    }
  }

  if (url.pathname === "/api/snapshot/team-forecasts") {
    try {
      const org = url.searchParams.get("org")?.trim() || "";
      const timeZone = url.searchParams.get("timezone")?.trim() || "UTC";
      const snapshot = await loadLatestSnapshot({ org, dataDirectory });
      if (!snapshot) return json(response, 404, { error: "No collected snapshot found." });
      const preferences = await listMemberTeamPreferences(snapshot.org).catch(() => []);
      const classified = applyMemberTeamPreferences(snapshot, preferences);
      const anchor = new Date(classified.generatedAt);
      const observations = await loadOrganizationPersonBacklogHistoryFromMariaDb({
        org: classified.org,
        since: new Date(anchor.getTime() - 30 * 86_400_000),
        until: new Date(anchor.getTime() + 86_400_000),
        limit: 100_000
      });
      return sendReport(request, response, {
        org: classified.org,
        generatedAt: classified.generatedAt,
        teamPreferencesUpdatedAt: classified.teamPreferencesUpdatedAt,
        timeZone,
        teams: await buildTeamForecasts({
          observations,
          members: classified.members,
          people: classified.people,
          timeZone
        })
      }, "team-forecasts-v2");
    } catch (error) {
      return json(response, 400, {
        error: error instanceof Error ? error.message : "Unable to build team forecasts."
      });
    }
  }

  if (url.pathname === "/api/snapshot/calendar") {
    try {
      const org = url.searchParams.get("org")?.trim() || "";
      const calendarRequest = validateCalendarRequest({
        month: url.searchParams.get("month")?.trim(),
        timeZone: url.searchParams.get("timezone")?.trim() || "UTC",
        view: url.searchParams.get("view")?.trim() || "monthly"
      });
      const window = calendarQueryWindow(calendarRequest.month, calendarRequest.view);
      const historyLimit = calendarRequest.view === "yearly" ? 100_000 : calendarRequest.view === "quarterly" ? 30_000 : 10_000;
      let observations = await loadBacklogSummaryHistoryFromMariaDb({
        org,
        since: window.since,
        until: window.until,
        limit: historyLimit
      });
      if (!observations.length && !mariaDbConfigured()) {
        observations = (await loadSnapshotHistory({ org, limit: historyLimit, dataDirectory }))
          .filter((snapshot) => {
            const generatedAt = Date.parse(snapshot.generatedAt);
            return generatedAt >= window.since.getTime() && generatedAt < window.until.getTime();
          })
          .map((snapshot) => ({ generatedAt: snapshot.generatedAt, summary: snapshot.summary }));
      }
      return json(response, 200, await buildBacklogCalendar(observations, calendarRequest));
    } catch (error) {
      return json(response, 400, {
        error: error instanceof Error ? error.message : "Unable to build the backlog calendar."
      });
    }
  }

  if (url.pathname === "/api/snapshot/person-history") {
    try {
      const org = url.searchParams.get("org")?.trim() || "";
      const login = url.searchParams.get("login")?.trim() || "";
      if (!org) throw new Error("An organization is required.");
      if (!/^[A-Za-z0-9-]{1,39}$/.test(login)) throw new Error("A valid GitHub login is required.");
      const requestOptions = validateCalendarRequest({
        month: url.searchParams.get("month")?.trim(),
        timeZone: url.searchParams.get("timezone")?.trim() || "UTC",
        view: url.searchParams.get("view")?.trim() || "monthly"
      });
      const window = personHistoryQueryWindow(requestOptions.month, requestOptions.view);
      const historyLimit = requestOptions.view === "yearly" ? 100_000 : requestOptions.view === "quarterly" ? 30_000 : 10_000;
      let observations = await loadPersonBacklogHistoryFromMariaDb({ org, login, ...window, limit: historyLimit });
      if (!observations.length) {
        const snapshots = await loadSnapshotHistory({ org, limit: historyLimit, dataDirectory });
        observations = snapshots.flatMap((snapshot) => {
          const generatedAt = Date.parse(snapshot.generatedAt);
          if (generatedAt < window.since.getTime() || generatedAt >= window.until.getTime()) return [];
          const person = (snapshot.people || []).find((entry) => String(entry.login || entry.id).toLowerCase() === login.toLowerCase());
          const member = (snapshot.members || []).find((entry) => String(entry.login || entry.id).toLowerCase() === login.toLowerCase());
          if (!person && !member) return [];
          const items = person?.items || [];
          const count = (predicate) => items.filter(predicate).length;
          return [{
            generatedAt: snapshot.generatedAt,
            summary: {
              neglectScore: Number(person?.neglectScore || 0),
              totalActions: items.length,
              newActions: count((item) => item.level === "new"),
              warnActions: count((item) => item.level === "warn"),
              criticalActions: count((item) => item.level === "crit"),
              nukeActions: count((item) => item.level === "nuke"),
              ghostActions: count((item) => item.ghost)
            }
          }];
        });
      }
      return json(response, 200, {
        org,
        login,
        ...(await buildPersonHistory(observations, requestOptions))
      });
    } catch (error) {
      return json(response, 400, {
        error: error instanceof Error ? error.message : "Unable to build the personal backlog history."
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
        if (!(await storedGithubCredentialStatus(org, dataDirectory)).configured) return json(response, 409, githubDisconnectedError(org));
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
      const summaryOnly = url.searchParams.get("view") === "summary";
      const report = await loadLatestContainerSecurityReport(org, { summaryOnly });
      if (!report) return json(response, 404, { error: "No completed container-security scan found." });
      return sendReport(request, response, report, summaryOnly ? "container-security-summary-v1" : "container-security");
    } catch (error) {
      return json(response, 500, { error: error instanceof Error ? error.message : "Unable to load container-security results." });
    }
  }

  if (url.pathname === "/api/container-security/findings") {
    if (request.method !== "GET") return json(response, 405, { error: "Method not allowed." });
    let org, packageName;
    const scannedAt = new Date(url.searchParams.get("scannedAt") || "");
    try {
      org = normalizeOrganization(url.searchParams.get("org") || "");
      packageName = normalizeContainerPackageName(url.searchParams.get("package"));
      if (!packageName || !Number.isFinite(scannedAt.getTime())) throw new Error("A package and valid scan time are required.");
    } catch (error) {
      return json(response, 400, { error: error.message });
    }
    try {
      const findings = await loadContainerPackageFindings(org, packageName, scannedAt);
      if (!findings) return json(response, 404, { error: "These scan details are unavailable. Refresh and try again." });
      return json(response, 200, { findings });
    } catch {
      return json(response, 500, { error: "Unable to load vulnerability details." });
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
        if (!(await storedGithubCredentialStatus(org, dataDirectory)).configured) return json(response, 409, githubDisconnectedError(org));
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
    if (request.method === "GET") {
      try {
        return json(response, 200, { organizations: await loadSavedOrganizations() });
      } catch (error) {
        return json(response, 500, { error: error instanceof Error ? error.message : "Unable to load organizations." });
      }
    }
    if (request.method !== "DELETE") return json(response, 405, { error: "Method not allowed." });
    if (!await requireAdmin(request, response)) return;
    let org;
    try {
      org = normalizeOrganization(url.searchParams.get("org"));
    } catch (error) {
      return json(response, 400, { error: error.message });
    }
    return changeOrganization(org, response, async () => {
      try {
        if (!(await loadSavedOrganizations()).includes(org)) return json(response, 404, { error: "This organization is not saved." });
        await markOrganizationRemoved(org, dataDirectory);
        try {
          await removeStoredGithubToken(org, dataDirectory);
        } catch (error) {
          await restoreRemovedOrganization(org, dataDirectory);
          throw error;
        }
        return json(response, 200, { org, removed: true, historyKept: true });
      } catch {
        return json(response, 500, { error: "Unable to remove this organization from Backlog Atlas." });
      }
    });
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
          const [chatWebhook, gmail] = await Promise.all([readStoredGoogleChatWebhook(), readStoredGmailConfig()]);
          if (schedule.deliveryArmed && !chatWebhook && !gmail) {
            return json(response, 409, { error: "Configure Google Chat or Gmail before enabling weekly delivery." });
          }
          if (schedule.priorityRemindersEnabled && !chatWebhook) {
            return json(response, 409, { error: "Configure Google Chat before enabling stale reminders. Gmail sends weekly personal summaries only." });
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
      const gmail = await readStoredGmailConfig();
      if (existing?.priorityRemindersEnabled || (!gmail && existing?.deliveryArmed)) {
        const schedule = validateDeliverySchedule({
          ...existing,
          deliveryArmed: gmail ? existing.deliveryArmed : false,
          priorityRemindersEnabled: false
        });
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
      return json(response, 400, { error: error instanceof Error ? error.message : "Unable to save delivery identity mappings." });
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

  if (url.pathname === "/api/gmail") {
    if (!["GET", "PUT", "DELETE"].includes(request.method)) return json(response, 405, { error: "Method not allowed." });
    if (!await requireDeliverySettingsAdmin(request, response)) return;
    const org = normalizeOrganization(url.searchParams.get("org")?.trim() || process.env.GITHUB_ORG || "");
    try {
      if (request.method === "GET") return json(response, 200, { org, ...await storedGmailStatus() });
      if (request.method === "PUT") {
        const body = await readJsonBody(request, 8192);
        const current = await readStoredGmailConfig();
        const update = resolveGmailConfigUpdate(body, current);
        const config = update.credentialsChanged ? await verifyGmailConfig(update.config) : update.config;
        const status = await saveStoredGmailConfig(config);
        return json(response, 200, { org, ...status, credentialsVerified: update.credentialsChanged });
      }
      await removeStoredGmailConfig();
      const existing = await loadDeliveryScheduleFromMariaDb(org);
      const chatWebhook = await readStoredGoogleChatWebhook();
      if (!chatWebhook && (existing?.deliveryArmed || existing?.priorityRemindersEnabled)) {
        const schedule = validateDeliverySchedule({ ...existing, deliveryArmed: false, priorityRemindersEnabled: false });
        await saveDeliveryScheduleToMariaDb(org, schedule);
        await writeJsonAtomic(deliverySchedulePath, schedule);
      }
      return json(response, 200, { org, configured: false, senderEmail: null, recipientEmail: null, updatedAt: null });
    } catch (error) {
      return json(response, 400, { error: error instanceof Error ? error.message : "Unable to update Gmail configuration." });
    }
  }

  if (url.pathname === "/api/gmail/person-sample") {
    if (request.method !== "POST") return json(response, 405, { error: "Method not allowed." });
    if (!await requireDeliverySettingsAdmin(request, response)) return;
    try {
      const body = await readJsonBody(request, 4096);
      const org = normalizeOrganization(body.org || process.env.GITHUB_ORG || "");
      const config = await readStoredGmailConfig();
      if (!config) return json(response, 409, { error: "Save and verify the Gmail account first." });
      const [backlog, schedule] = await Promise.all([
        loadLatestSnapshot({ org, dataDirectory }),
        loadDeliveryScheduleFromMariaDb(org)
      ]);
      if (!backlog) return json(response, 404, { error: `No collected backlog snapshot is available for ${org}.` });
      const person = selectHighestBacklogPerson(backlog);
      if (!person) return json(response, 404, { error: `No human-owned open backlog is available for ${org}.` });
      const result = await sendGmailMessage(config, buildGmailPersonBacklogMessage(backlog, person, {
        dashboardUrl, timezone: schedule?.timezone || defaultDeliverySchedule.timezone, sample: true
      }));
      return json(response, 200, {
        delivered: true, org, messageId: result.messageId || null, recipientEmail: config.recipientEmail,
        githubLogin: person.login || person.id, actionCount: person.items.length,
        snapshotGeneratedAt: backlog.generatedAt
      });
    } catch (error) {
      return json(response, 502, { error: error instanceof Error ? error.message : "Gmail personal sample delivery failed." });
    }
  }

  if (url.pathname === "/api/gmail/manager-sample") {
    if (request.method !== "POST") return json(response, 405, { error: "Method not allowed." });
    if (!await requireDeliverySettingsAdmin(request, response)) return;
    try {
      const body = await readJsonBody(request, 4096);
      const org = normalizeOrganization(body.org || process.env.GITHUB_ORG || "");
      const config = await readStoredGmailConfig();
      if (!config) return json(response, 409, { error: "Save and verify the Gmail account first." });
      const [backlog, schedule] = await Promise.all([
        loadLatestSnapshot({ org, dataDirectory }),
        loadDeliveryScheduleFromMariaDb(org)
      ]);
      if (!backlog) return json(response, 404, { error: `No collected backlog snapshot is available for ${org}.` });
      const message = buildGmailManagerSummaryMessage(backlog, {
        dashboardUrl, timezone: schedule?.timezone || defaultDeliverySchedule.timezone, sample: true
      });
      const result = await sendGmailMessage(config, message);
      return json(response, 200, {
        delivered: true, org, messageId: result.messageId || null, recipientEmail: config.recipientEmail,
        memberCount: message.memberCount, actionCount: message.actionCount,
        snapshotGeneratedAt: backlog.generatedAt
      });
    } catch (error) {
      return json(response, 502, { error: error instanceof Error ? error.message : "Gmail manager sample delivery failed." });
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
      const organization = normalizeOrganization(body.org);
      const connected = await listConfiguredGithubOrganizations(dataDirectory);
      const organizations = await excludeRemovedOrganizations(await loadOrganizationRegistry(organizationRegistryPath, connected), dataDirectory);
      const existingOrganization = organizations.some((entry) => entry.toLowerCase() === organization.toLowerCase());
      if (!existingOrganization && !await requireAdmin(request, response)) return;
      if (!connected.includes(organization)) return json(response, 409, githubDisconnectedError(organization));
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
      data.people = summarizePeople(data.people);
      return json(response, 200, data);
    } catch (error) {
      return json(response, 502, {
        error: error instanceof Error ? error.message : "Unable to load GitHub backlog."
      });
    }
  }

  const normalizedPath = url.pathname === "/" ? "/" : url.pathname.replace(/\/+$/, "");
  const dashboardRoutes = new Set(["/", "/backlog", "/members", "/organization", "/repository-health", "/settings"]);
  const requested = dashboardRoutes.has(normalizedPath)
    ? "index.html"
    : normalizedPath === "/acknowledge" ? "acknowledge.html" : normalizedPath.slice(1);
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
}

const server = createServer(withRequestErrorBoundary(handleRequest, (error) => {
  // Don't log request URLs or raw errors here; they can contain tokens or private data.
  console.error(`[http] Unexpected request failure (${error?.code || error?.name || "Error"}).`);
}));

try {
  if (mariaDbConfigured()) {
    if (!(await getAdminSession(""))?.configured) {
      const key = await ensureAdminSetupKey(dataDirectory);
      console.log(`[setup] Administrator setup key: ${key}`);
      console.log("[setup] Open Home → Set up administrator. This key stops working after the first administrator is created.");
    } else {
      const organizations = mergeOrganizations([
        ...await loadOrganizationRegistry(organizationRegistryPath),
        ...await listOrganizationsFromMariaDb(),
        ...await listConfiguredGithubOrganizations(dataDirectory)
      ]);
      const migrated = await migrateLegacyGithubToken({ organizations, verify: verifyOrganizationGithubToken, directory: dataDirectory });
      if (migrated) console.log(`[setup] Migrated the legacy dashboard credential to ${migrated}.`);
    }
  }
} catch (error) {
  console.error("[setup] Could not complete startup setup. Check database connectivity or connect the organization token through Home.");
}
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
