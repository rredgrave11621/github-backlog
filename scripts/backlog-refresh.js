import { spawn } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  DEFAULT_BACKLOG_REFRESH_SECONDS,
  DEFAULT_CORE_RESERVE,
  DEFAULT_SEARCH_RESERVE,
  evaluateBacklogBudget,
  parseBoundedInteger
} from "../lib/backlog-refresh-control.js";
import { ghJson } from "../lib/gh-client.js";
import { listConfiguredGithubOrganizations } from "../lib/github-credentials.js";
import {
  loadOrganizationRegistry,
  normalizeOrganization,
  registerOrganization,
  saveOrganizationRegistry
} from "../lib/organization-registry.js";

const defaultOrg = process.env.GITHUB_ORG ? normalizeOrganization(process.env.GITHUB_ORG) : "";
const dataDirectory = resolve(process.env.DATA_DIR || "data");
const intervalSeconds = parseBoundedInteger(process.env.BACKLOG_REFRESH_SECONDS, DEFAULT_BACKLOG_REFRESH_SECONDS, {
  name: "BACKLOG_REFRESH_SECONDS", minimum: 300, maximum: 86_400
});
const staleDays = parseBoundedInteger(process.env.STALE_DAYS, 7, {
  name: "STALE_DAYS", minimum: 1, maximum: 3650
});
const concurrency = parseBoundedInteger(process.env.GH_CONCURRENCY, 6, {
  name: "GH_CONCURRENCY", minimum: 1, maximum: 12
});
const coreReserve = parseBoundedInteger(process.env.BACKLOG_CORE_RESERVE, DEFAULT_CORE_RESERVE, {
  name: "BACKLOG_CORE_RESERVE", minimum: 0, maximum: 4500
});
const searchReserve = parseBoundedInteger(process.env.BACKLOG_SEARCH_RESERVE, DEFAULT_SEARCH_RESERVE, {
  name: "BACKLOG_SEARCH_RESERVE", minimum: 0, maximum: 29
});
const requestPath = resolve(dataDirectory, "backlog-refresh-request.json");
const statusPath = resolve(dataDirectory, "backlog-refresh-status.json");
const organizationRegistryPath = resolve(dataDirectory, "backlog-organizations.json");

let stopped = false;
let child = null;
let lastHandledRequestId = null;
let nextRunAt = Date.now();
let status = {
  state: "starting",
  org: defaultOrg,
  intervalSeconds,
  lastRequestId: null,
  completedRequestId: null,
  failedRequestId: null,
  lastStartedAt: null,
  lastCompletedAt: null,
  lastError: null,
  nextRunAt: new Date(nextRunAt).toISOString(),
  updatedAt: new Date().toISOString()
};

function safeName(value) {
  return value.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-|-$/g, "");
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    console.warn(`[backlog-collector] ignored invalid control file ${path}: ${error.message}`);
    return null;
  }
}

async function writeJsonAtomic(path, value) {
  await mkdir(dataDirectory, { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
}

async function publish(changes) {
  status = { ...status, ...changes, updatedAt: new Date().toISOString() };
  await writeJsonAtomic(statusPath, status);
}

function outputPath(targetOrg) {
  const timestamp = new Date().toISOString().replaceAll(":", "").replace(".", "-");
  return resolve(dataDirectory, `${safeName(targetOrg)}-${timestamp}.json`);
}

function collect(path, targetOrg) {
  return new Promise((resolveCollect) => {
    child = spawn(process.execPath, [
      "scripts/collect-github.js",
      "--org", targetOrg,
      "--stale-days", String(staleDays),
      "--concurrency", String(concurrency),
      "--out", path
    ], { stdio: "inherit", env: process.env });
    child.once("exit", (code, signal) => {
      child = null;
      resolveCollect({ ok: code === 0, detail: signal || `exit ${code}` });
    });
  });
}

async function attempt(request = null, targetOrg = defaultOrg) {
  const requestId = request?.requestId || null;
  let decision;
  try {
    decision = evaluateBacklogBudget(await ghJson(["api", "rate_limit"], { org: targetOrg }), { coreReserve, searchReserve });
  } catch (error) {
    const message = `Unable to check GitHub API budget: ${error.message}`;
    if (requestId) lastHandledRequestId = requestId;
    nextRunAt = Date.now() + Math.min(intervalSeconds, 300) * 1000;
    await publish({
      state: "error", org: targetOrg, lastRequestId: requestId || status.lastRequestId,
      failedRequestId: requestId, activeRequestId: null, lastError: message,
      nextRunAt: new Date(nextRunAt).toISOString()
    });
    console.error(`[backlog-collector] ${message}`);
    return "error";
  }

  if (!decision.allowed) {
    nextRunAt = decision.deferUntil;
    await publish({
      state: "deferred", org: targetOrg, activeRequestId: requestId, lastError: decision.reason,
      rateLimit: decision.budget, nextRunAt: new Date(nextRunAt).toISOString()
    });
    console.warn(`[backlog-collector] ${decision.reason} Deferred until ${new Date(nextRunAt).toISOString()}`);
    return "deferred";
  }

  if (requestId) lastHandledRequestId = requestId;
  const startedAt = new Date().toISOString();
  await publish({
    state: "running", org: targetOrg, activeRequestId: requestId,
    lastRequestId: requestId || status.lastRequestId, lastStartedAt: startedAt,
    lastError: null, rateLimit: decision.budget
  });
  console.log(`[backlog-collector] starting ${requestId ? "manual" : "scheduled"} ${targetOrg} collection at ${startedAt}`);
  const result = await collect(outputPath(targetOrg), targetOrg);
  nextRunAt = Date.now() + intervalSeconds * 1000;

  if (result.ok) {
    const completedAt = new Date().toISOString();
    if (requestId) await registerOrganization(organizationRegistryPath, targetOrg, [defaultOrg]);
    await publish({
      state: "idle", activeRequestId: null,
      completedRequestId: requestId || status.completedRequestId,
      failedRequestId: null, lastCompletedAt: completedAt, lastError: null,
      nextRunAt: new Date(nextRunAt).toISOString()
    });
    console.log(`[backlog-collector] collection completed at ${completedAt}`);
    return "completed";
  } else {
    const message = `Collection failed (${result.detail}); the last valid snapshot remains available.`;
    await publish({
      state: "error", activeRequestId: null,
      failedRequestId: requestId, lastError: message,
      nextRunAt: new Date(nextRunAt).toISOString()
    });
    console.error(`[backlog-collector] ${message}`);
    return "error";
  }
}

async function initialize() {
  await mkdir(dataDirectory, { recursive: true });
  const organizations = await loadOrganizationRegistry(organizationRegistryPath, [defaultOrg]);
  await saveOrganizationRegistry(organizationRegistryPath, organizations);
  const previous = await readJson(statusPath);
  if (previous) {
    lastHandledRequestId = previous.lastRequestId || null;
    status = { ...status, ...previous, state: "starting", activeRequestId: null, updatedAt: new Date().toISOString() };
  }
  await publish({ state: "starting", nextRunAt: new Date(nextRunAt).toISOString() });
}

async function loop() {
  while (!stopped) {
    const request = await readJson(requestPath);
    const pendingRequest = request?.requestId && request.requestId !== lastHandledRequestId ? request : null;
    if (pendingRequest) {
      try {
        await attempt(pendingRequest, normalizeOrganization(pendingRequest.org));
      } catch (error) {
        lastHandledRequestId = pendingRequest.requestId;
        await publish({
          state: "error", lastRequestId: pendingRequest.requestId,
          failedRequestId: pendingRequest.requestId, activeRequestId: null,
          lastError: error.message
        });
      }
    } else if (Date.now() >= nextRunAt) {
      const organizations = await listConfiguredGithubOrganizations(dataDirectory);
      if (!organizations.length) nextRunAt = Date.now() + 10_000;
      for (const targetOrg of organizations) {
        if (stopped) break;
        await attempt(null, targetOrg);
      }
    }
    if (!stopped) await new Promise((resolveWait) => setTimeout(resolveWait, 2_000));
  }
}

function stop(signal) {
  stopped = true;
  if (child) child.kill("SIGTERM");
  console.log(`[backlog-collector] stopping on ${signal}`);
}

process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));

await initialize();
await loop();
