import { spawn } from "node:child_process";
import { hostname } from "node:os";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { discoverGhcrTargets, listGhcrPackages, summarizeContainerImages, summarizeGhcrPackages, summarizeTrivyReport } from "../lib/container-security.js";
import {
  claimNextContainerScan, completeContainerScanRequest, ensureContainerScanSchedule, failContainerScanRequest,
  listDueContainerInventories, persistContainerSecurityReport, saveContainerInventory,
  queueDueContainerScans, recoverInterruptedContainerScans,
  updateContainerScanProgress, upsertCurrentContainerImage
} from "../lib/container-security-store.js";
import { ghJson } from "../lib/gh-client.js";
import { listConfiguredGithubOrganizations, readStoredGithubToken } from "../lib/github-credentials.js";
import { closeMariaDbPool } from "../lib/mariadb.js";
import { artifactGraceMs, pruneContainerArtifacts } from "../lib/container-artifact-retention.js";

const pollSeconds = Number(process.env.CONTAINER_SCAN_POLL_SECONDS || 30);
const scanTimeoutMinutes = Number(process.env.CONTAINER_SCAN_TIMEOUT_MINUTES || 15);
const platform = process.env.CONTAINER_SCAN_PLATFORM || "linux/amd64";
const discoveryConcurrency = Number(process.env.CONTAINER_SCAN_DISCOVERY_CONCURRENCY || 4);
const dataDirectory = resolve(process.env.DATA_DIR || "data");
const cacheDirectory = resolve(process.env.TRIVY_CACHE_DIR || ".cache/trivy");
const workerId = `${hostname()}:${process.pid}`;
const pruneArtifacts = /^(?:1|true|yes)$/i.test(process.env.CONTAINER_SCAN_PRUNE_ARTIFACTS || "");
if (!Number.isInteger(pollSeconds) || pollSeconds < 10 || pollSeconds > 3600) throw new Error("CONTAINER_SCAN_POLL_SECONDS must be between 10 and 3600.");
if (!Number.isInteger(scanTimeoutMinutes) || scanTimeoutMinutes < 1 || scanTimeoutMinutes > 60) throw new Error("CONTAINER_SCAN_TIMEOUT_MINUTES must be a whole number from 1 to 60.");
if (!/^linux\/[a-z0-9_.-]+$/i.test(platform)) throw new Error("CONTAINER_SCAN_PLATFORM must look like linux/amd64.");
if (!Number.isInteger(discoveryConcurrency) || discoveryConcurrency < 1 || discoveryConcurrency > 8) throw new Error("CONTAINER_SCAN_DISCOVERY_CONCURRENCY must be between 1 and 8.");

let stopped = false;
let timer = null;
let wake = null;
let nextInventoryCheck = 0;
let nextArtifactPrune = 0;

async function pruneSupersededArtifacts() {
  if (!pruneArtifacts || Date.now() < nextArtifactPrune) return;
  nextArtifactPrune = Date.now() + artifactGraceMs;
  try {
    const { removed, removedBytes } = await pruneContainerArtifacts({ dataDirectory, apply: true });
    console.log(`[container-retention] removed ${removed} superseded files (${removedBytes} bytes)`);
  } catch (error) {
    console.warn(`[container-retention] cleanup stopped: ${error.message}`);
  }
}

async function refreshContainerInventories(connectedOrganizations) {
  const now = Date.now();
  if (now < nextInventoryCheck) return;
  nextInventoryCheck = now + 5 * 60_000;
  if (!connectedOrganizations.size) return;
  for (const org of await listDueContainerInventories(new Date(now - 60 * 60_000))) {
    if (stopped) break;
    if (!connectedOrganizations.has(org.toLowerCase())) continue;
    try {
      const packages = summarizeGhcrPackages(await listGhcrPackages(org));
      await saveContainerInventory(org, packages);
      await ensureContainerScanSchedule(org);
      console.log(`[container-security] ${org}: refreshed inventory of ${packages.length} GHCR packages`);
    } catch (error) {
      console.warn(`[container-security] ${org}: GHCR inventory refresh failed; keeping the last successful inventory (${error.message})`);
    }
  }
}

function command(program, args, { env = process.env, input = null, timeoutMs = 20 * 60 * 1000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(program, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timerId = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => { clearTimeout(timerId); reject(error); });
    child.on("close", (code, signal) => {
      clearTimeout(timerId);
      if (code === 0) resolvePromise({ stdout, stderr });
      else reject(new Error(`${program} failed (${signal || `exit ${code}`}): ${(stderr || stdout).trim().slice(-4000)}`));
    });
    if (input !== null) child.stdin.end(input);
    else child.stdin.end();
  });
}

function stamp(value = new Date()) { return value.toISOString().replaceAll(":", "").replace(/\.\d{3}Z$/, "Z"); }
function safeName(value) { return String(value).toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-|-$/g, ""); }

async function atomicWrite(path, content) {
  const temporary = `${path}.partial-${process.pid}`;
  await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
}

async function vulnerabilityDatabaseUpdatedAt() {
  try {
    const metadata = JSON.parse(await readFile(join(cacheDirectory, "db", "metadata.json"), "utf8"));
    return metadata.UpdatedAt || metadata.updatedAt || null;
  } catch { return null; }
}

async function vulnerabilityDatabaseCacheFresh(maxAgeMs = 6 * 60 * 60 * 1000) {
  try {
    const info = await stat(join(cacheDirectory, "db", "metadata.json"));
    return Date.now() - info.mtimeMs < maxAgeMs;
  } catch { return false; }
}

async function prepareTrivy(token, username, dockerConfig) {
  await mkdir(cacheDirectory, { recursive: true });
  const env = { ...process.env, DOCKER_CONFIG: dockerConfig };
  await command("trivy", ["registry", "login", "--username", username, "--password-stdin", "ghcr.io"], { env, input: `${token}\n`, timeoutMs: 60_000 });
  if (!await vulnerabilityDatabaseCacheFresh()) {
    await command("trivy", ["image", "--download-db-only", "--cache-dir", cacheDirectory, "--no-progress"], { env });
    try {
      await command("trivy", ["image", "--download-java-db-only", "--cache-dir", cacheDirectory, "--no-progress"], { env });
    } catch (error) {
      console.warn(`[container-security] Java vulnerability database update skipped: ${error.message}`);
    }
  }
  const version = await command("trivy", ["--version"], { env, timeoutMs: 30_000 });
  return { env, version: version.stdout.match(/Version:\s*([^\s]+)/i)?.[1] || version.stdout.trim().split(/\s+/).at(-1) || "unknown" };
}

async function scanTarget(org, target, trivyEnv, artifactDirectory) {
  const scannedAt = new Date().toISOString();
  const digestPart = target.digest.replace("sha256:", "").slice(0, 16);
  const artifactName = `${safeName(target.packageName)}-${digestPart}-${platform.replace("/", "-")}.trivy.json`;
  const artifactPath = join(artifactDirectory, artifactName);
  const reference = `ghcr.io/${org}/${target.packageName}@${target.digest}`;
  try {
    await command("trivy", [
      "image", "--image-src", "remote", "--scanners", "vuln", "--format", "json",
      "--output", artifactPath, "--no-progress", "--cache-dir", cacheDirectory,
      "--cache-backend", "memory", "--timeout", `${scanTimeoutMinutes}m`,
      "--platform", platform, "--skip-db-update", "--skip-java-db-update", reference
    ], { env: trivyEnv, timeoutMs: (scanTimeoutMinutes + 5) * 60_000 });
    const parsed = JSON.parse(await readFile(artifactPath, "utf8"));
    const summary = summarizeTrivyReport(parsed);
    return {
      ...target, platform, scannedAt, risk: summary.risk, counts: summary.counts,
      findingCount: summary.findingCount, fixableCount: summary.fixableCount,
      priorityFindingCount: summary.priorityFindingCount,
      unfixedPriorityCount: summary.unfixedPriorityCount,
      findings: summary.priorityFindings.slice(0, 100), artifactPath, error: null
    };
  } catch (error) {
    return {
      ...target, platform, scannedAt, risk: "failed",
      counts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 },
      findingCount: 0, fixableCount: 0, priorityFindingCount: 0,
      unfixedPriorityCount: 0, findings: [], artifactPath: null, error: error.message
    };
  }
}

async function runScan(request) {
  const token = await readStoredGithubToken(request.org);
  if (!token) throw new Error(`No GitHub token is connected for ${request.org}. Configure one in the dashboard with read:packages access.`);
  const startedAt = new Date().toISOString();
  console.log(`[container-security] discovering GHCR packages for ${request.org}`);
  let discovery;
  try {
    const inventory = await listGhcrPackages(request.org);
    if (!request.packageName) await saveContainerInventory(request.org, summarizeGhcrPackages(inventory));
    discovery = await discoverGhcrTargets(request.org, {
      concurrency: discoveryConcurrency,
      packageName: request.packageName,
      inventory,
      onProgress: async ({ completed, total, packageName }) => {
        await updateContainerScanProgress(request.id, completed, total);
        if (completed === total || completed % 10 === 0) {
          console.log(`[container-security] discovered ${completed}/${total} package histories · latest ${packageName}`);
        }
      }
    });
  } catch (error) {
    throw new Error(`${error.message} The saved token may need the read:packages scope and organization SSO authorization.`);
  }
  const checkedAt = new Date().toISOString();
  const untagged = discovery.untagged.map((pkg) => ({ ...pkg, risk: "no_tag", platform, checkedAt }));
  for (const image of untagged) await upsertCurrentContainerImage({ org: request.org, requestId: request.id, image });
  await updateContainerScanProgress(request.id, 0, discovery.targets.length);
  const authDirectory = discovery.targets.length ? await mkdtemp(join(tmpdir(), "backlog-atlas-trivy-auth-")) : null;
  const artifactDirectory = join(dataDirectory, "container-security", safeName(request.org), stamp(new Date(startedAt)));
  try {
    await mkdir(artifactDirectory, { recursive: true });
    const account = authDirectory ? await ghJson(["api", "user"], { token, timeout: 20_000 }) : null;
    const trivy = account ? await prepareTrivy(token, account.login, authDirectory) : null;
    const vulnerabilityDbUpdatedAt = trivy ? await vulnerabilityDatabaseUpdatedAt() : null;
    const images = [];
    for (const [index, target] of discovery.targets.entries()) {
      if (stopped) throw new Error("Container scan worker is stopping.");
      console.log(`[container-security] scanning ${target.packageName}@${target.digest.slice(0, 19)} (${index + 1}/${discovery.targets.length})`);
      const image = await scanTarget(request.org, target, trivy.env, artifactDirectory);
      images.push(image);
      await upsertCurrentContainerImage({
        org: request.org,
        requestId: request.id,
        image,
        trivyVersion: trivy.version,
        vulnerabilityDbUpdatedAt
      });
      await updateContainerScanProgress(request.id, index + 1, discovery.targets.length);
    }
    const generatedAt = new Date().toISOString();
    const report = {
      org: request.org,
      source: "trivy",
      startedAt,
      generatedAt,
      platform,
      selectionPolicy: "newest-tagged-digest-from-github-version-order",
      trivyVersion: trivy?.version || null,
      vulnerabilityDbUpdatedAt,
      scope: request.packageName ? { type: "package", packageName: request.packageName } : { type: "organization" },
      packagesWithoutTaggedImage: untagged.map((image) => image.packageName),
      summary: summarizeContainerImages([...images, ...untagged], discovery.packages),
      images
    };
    await atomicWrite(join(artifactDirectory, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
    await persistContainerSecurityReport(request.id, report);
    await completeContainerScanRequest(request.id);
    console.log(`[container-security] ${request.org}${request.packageName ? `/${request.packageName}` : ""} complete: ${images.length} image result${images.length === 1 ? "" : "s"} updated`);
  } finally {
    if (authDirectory) await rm(authDirectory, { recursive: true, force: true });
  }
}

function delay() {
  return new Promise((resolvePromise) => {
    wake = resolvePromise;
    timer = setTimeout(() => { timer = null; wake = null; resolvePromise(); }, pollSeconds * 1000);
  });
}

async function loop() {
  while (!stopped) {
    try {
      await pruneSupersededArtifacts();
      if (stopped) break;
      const connectedOrganizations = new Set(await listConfiguredGithubOrganizations(dataDirectory));
      await refreshContainerInventories(connectedOrganizations);
      if (stopped) break;
      const due = await queueDueContainerScans(new Date(), connectedOrganizations);
      for (const item of due) console.log(`[container-security] queued ${item.org}/${item.packageName} after ${item.cooldownHours}h cooldown`);
      const request = await claimNextContainerScan(workerId);
      if (!request) await delay();
      else {
        try { await runScan(request); }
        catch (error) {
          await failContainerScanRequest(request.id, error);
          console.error(`[container-security] ${request.org} failed: ${error.message}`);
        }
      }
    } catch (error) {
      console.error(`[container-security] worker error: ${error.message}`);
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
  console.log(`[container-security] stopping on ${signal}`);
}

process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
await recoverInterruptedContainerScans(workerId);
await loop();
