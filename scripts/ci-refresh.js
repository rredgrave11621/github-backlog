import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { loadOrganizationRegistry } from "../lib/organization-registry.js";

const defaultOrg = process.env.GITHUB_ORG || "";
const intervalSeconds = Number(process.env.CI_REFRESH_SECONDS || 300);
const dataDirectory = process.env.DATA_DIR || "data";
const organizationRegistryPath = resolve(dataDirectory, "backlog-organizations.json");
const concurrency = process.env.GH_CONCURRENCY || "6";

if (!Number.isInteger(intervalSeconds) || intervalSeconds < 60 || intervalSeconds > 86_400) {
  throw new Error("CI_REFRESH_SECONDS must be an integer between 60 and 86400.");
}

let stopped = false;
let child = null;
let timer = null;

function collect(org) {
  return new Promise((resolve) => {
    const startedAt = new Date();
    console.log(`[ci-collector] starting ${org} inventory at ${startedAt.toISOString()}`);
    child = spawn(process.execPath, [
      "scripts/collect-ci-inventory.js",
      "--org", org,
      "--data-dir", dataDirectory,
      "--concurrency", concurrency
    ], { stdio: "inherit", env: process.env });
    child.once("exit", (code, signal) => {
      child = null;
      if (code === 0) console.log(`[ci-collector] inventory completed at ${new Date().toISOString()}`);
      else console.error(`[ci-collector] inventory failed (${signal || `exit ${code}`}); the last valid report remains available`);
      resolve();
    });
  });
}

async function loop() {
  try {
    for (const org of await loadOrganizationRegistry(organizationRegistryPath, [defaultOrg])) {
      if (stopped) break;
      await collect(org);
    }
  } catch (error) {
    console.error(`[ci-collector] could not read saved organizations: ${error.message}`);
  }
  if (stopped) return;
  console.log(`[ci-collector] next scan in ${intervalSeconds} seconds`);
  timer = setTimeout(loop, intervalSeconds * 1000);
}

function stop(signal) {
  stopped = true;
  if (timer) clearTimeout(timer);
  if (child) child.kill("SIGTERM");
  console.log(`[ci-collector] stopping on ${signal}`);
}

process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));

await loop();
