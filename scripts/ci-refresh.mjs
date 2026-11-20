import { spawn } from "node:child_process";

const org = process.env.GITHUB_ORG || "";
const intervalSeconds = Number(process.env.CI_REFRESH_SECONDS || 300);
const dataDirectory = process.env.DATA_DIR || "data";
const concurrency = process.env.GH_CONCURRENCY || "6";

if (!org) throw new Error("GITHUB_ORG is required for CI inventory refresh.");
if (!Number.isInteger(intervalSeconds) || intervalSeconds < 60 || intervalSeconds > 86_400) {
  throw new Error("CI_REFRESH_SECONDS must be an integer between 60 and 86400.");
}

let stopped = false;
let child = null;
let timer = null;

function collect() {
  return new Promise((resolve) => {
    const startedAt = new Date();
    console.log(`[ci-refresh] starting ${org} inventory at ${startedAt.toISOString()}`);
    child = spawn(process.execPath, [
      "scripts/collect-ci-inventory.mjs",
      "--org", org,
      "--data-dir", dataDirectory,
      "--concurrency", concurrency
    ], { stdio: "inherit", env: process.env });
    child.once("exit", (code, signal) => {
      child = null;
      if (code === 0) console.log(`[ci-refresh] inventory completed at ${new Date().toISOString()}`);
      else console.error(`[ci-refresh] inventory failed (${signal || `exit ${code}`}); the last valid report remains available`);
      resolve();
    });
  });
}

async function loop() {
  await collect();
  if (stopped) return;
  console.log(`[ci-refresh] next scan in ${intervalSeconds} seconds`);
  timer = setTimeout(loop, intervalSeconds * 1000);
}

function stop(signal) {
  stopped = true;
  if (timer) clearTimeout(timer);
  if (child) child.kill("SIGTERM");
  console.log(`[ci-refresh] stopping on ${signal}`);
}

process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));

await loop();
