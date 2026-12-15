import { hostname } from "node:os";
import {
  claimNextTestHealthAudit,
  completeTestHealthAudit,
  failTestHealthAudit,
  queueDueTestHealthAudits,
  recoverStaleTestHealthAudits,
  updateTestHealthAuditProgress
} from "../lib/repository-audit-schedule.js";
import { closeMariaDbPool } from "../lib/mariadb.js";
import { listConfiguredGithubOrganizations } from "../lib/github-credentials.js";
import { runTestHealthAudit } from "./collect-test-health.js";

const pollSeconds = Number(process.env.TEST_HEALTH_AUDIT_POLL_SECONDS || 30);
const dataDirectory = process.env.DATA_DIR || "data";
const concurrency = Number(process.env.TEST_HEALTH_CONCURRENCY || process.env.GH_CONCURRENCY || 4);
const workerId = `${hostname()}:${process.pid}`;
if (!Number.isInteger(pollSeconds) || pollSeconds < 10 || pollSeconds > 3600) throw new Error("TEST_HEALTH_AUDIT_POLL_SECONDS must be between 10 and 3600.");
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 12) throw new Error("TEST_HEALTH_CONCURRENCY must be between 1 and 12.");

let stopped = false;
let timer = null;
let wake = null;

function delay() {
  return new Promise((resolve) => {
    wake = resolve;
    timer = setTimeout(() => {
      timer = null;
      wake = null;
      resolve();
    }, pollSeconds * 1000);
  });
}

async function runRequest(request) {
  console.log(`[test-health-audit] ${request.source} audit ${request.id} started for ${request.org}`);
  let progressWrite = Promise.resolve();
  try {
    const report = await runTestHealthAudit({
      org: request.org,
      dataDirectory,
      concurrency,
      onProgress: ({ current, total }) => {
        progressWrite = progressWrite
          .catch(() => {})
          .then(() => updateTestHealthAuditProgress(request.id, current, total));
      }
    });
    await progressWrite;
    await completeTestHealthAudit(request.id);
    console.log(`[test-health-audit] ${request.org} completed: ${report.summary.repositories} repositories`);
  } catch (error) {
    await progressWrite.catch(() => {});
    await failTestHealthAudit(request.id, error);
    console.error(`[test-health-audit] ${request.org} failed: ${error.message}`);
  }
}

async function loop() {
  await recoverStaleTestHealthAudits();
  while (!stopped) {
    try {
      const due = await queueDueTestHealthAudits(new Date(), new Set(await listConfiguredGithubOrganizations(dataDirectory)));
      for (const request of due) console.log(`[test-health-audit] queued ${request.org} for ${request.scheduledFor}`);
      const request = await claimNextTestHealthAudit(workerId);
      if (request) await runRequest(request);
      else await delay();
    } catch (error) {
      console.error(`[test-health-audit] scheduler error: ${error.message}`);
      await delay();
    }
  }
  await closeMariaDbPool();
}

function stop(signal) {
  stopped = true;
  if (timer) clearTimeout(timer);
  if (wake) wake();
  timer = null;
  wake = null;
  console.log(`[test-health-audit] stopping on ${signal}`);
}

process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
await loop();
