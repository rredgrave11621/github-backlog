import { execFile } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { promisify } from "node:util";
import { normalizeGithubToken, readStoredGithubToken } from "./github-credentials.js";
import { normalizeOrganization } from "./organization-registry.js";

const execFileAsync = promisify(execFile);
const organizationContext = new AsyncLocalStorage();

export function withGithubOrganization(org, operation) {
  return organizationContext.run(normalizeOrganization(org), operation);
}

export async function ghRaw(args, { timeout = 120_000, token: explicitToken, org = organizationContext.getStore() } = {}) {
  if (!explicitToken && !org) throw new Error("A GitHub organization is required for collection.");
  const token = explicitToken ? normalizeGithubToken(explicitToken) : await readStoredGithubToken(org);
  if (!token) throw new Error(`No GitHub token is connected for ${org}. Ask an administrator to connect it in the dashboard.`);
  try {
    return await execFileAsync("gh", args, {
      encoding: "utf8",
      maxBuffer: 30 * 1024 * 1024,
      timeout,
      // These exist only in this child process; deployment environment tokens are never read.
      env: { ...process.env, GH_HOST: "github.com", GH_TOKEN: token, GITHUB_TOKEN: token, GH_PROMPT_DISABLED: "1" }
    });
  } catch (error) {
    const detail = error?.stderr?.trim() || error?.stdout?.trim() || error?.message || "Unknown gh CLI error";
    throw new Error(`GitHub CLI request failed: ${detail}`);
  }
}

export async function ghJson(args, options) {
  const { stdout } = await ghRaw(args, options);
  try {
    return JSON.parse(stdout);
  } catch (error) {
    throw new Error(`GitHub CLI returned invalid JSON for "gh ${args.join(" ")}": ${error.message}`);
  }
}

export async function verifyGhAuth(org) {
  await ghRaw(["api", "user", "--silent"], { org, timeout: 15_000 });
  return true;
}

export async function mapLimit(items, limit, mapper) {
  const results = new Array(items.length);
  let cursor = 0;

  async function worker() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await mapper(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export async function pagedGet(endpoint, fields = {}, maxPages = 10, options) {
  const values = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const response = await ghJson([
      "api",
      "-X", "GET",
      endpoint,
      ...Object.entries(fields).flatMap(([key, value]) => ["-f", `${key}=${value}`]),
      "-f", "per_page=100",
      "-f", `page=${page}`
    ], options);
    if (!Array.isArray(response)) throw new Error(`Expected an array from GitHub endpoint ${endpoint}.`);
    values.push(...response);
    if (response.length < 100) break;
  }
  return values;
}
