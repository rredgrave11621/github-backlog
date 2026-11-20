import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveGithubToken } from "./github-credentials.mjs";

const execFileAsync = promisify(execFile);

export async function ghRaw(args, { timeout = 120_000, token: explicitToken } = {}) {
  try {
    const token = await resolveGithubToken(explicitToken);
    return await execFileAsync("gh", args, {
      encoding: "utf8",
      maxBuffer: 30 * 1024 * 1024,
      timeout,
      env: token ? { ...process.env, GH_TOKEN: token, GITHUB_TOKEN: token } : process.env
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

export async function verifyGhAuth() {
  try {
    await ghRaw(["api", "user", "--silent"], { timeout: 15_000 });
    return true;
  } catch (error) {
    throw new Error(`GitHub authentication is not ready. Provide GH_TOKEN or run "gh auth login -h github.com". ${error.message}`);
  }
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

export async function pagedGet(endpoint, fields = {}, maxPages = 10) {
  const values = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const response = await ghJson([
      "api",
      "-X", "GET",
      endpoint,
      ...Object.entries(fields).flatMap(([key, value]) => ["-f", `${key}=${value}`]),
      "-f", "per_page=100",
      "-f", `page=${page}`
    ]);
    if (!Array.isArray(response)) throw new Error(`Expected an array from GitHub endpoint ${endpoint}.`);
    values.push(...response);
    if (response.length < 100) break;
  }
  return values;
}
