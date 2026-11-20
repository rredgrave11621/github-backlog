import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const MINIMUM_TOKEN_LENGTH = 20;
const MAXIMUM_TOKEN_LENGTH = 512;

export function githubCredentialPath(env = process.env) {
  if (env.GH_TOKEN_FILE) return resolve(env.GH_TOKEN_FILE);
  return resolve(env.DATA_DIR || "data", "github-token");
}

export function normalizeGithubToken(value) {
  const token = String(value || "").trim();
  if (token.length < MINIMUM_TOKEN_LENGTH || token.length > MAXIMUM_TOKEN_LENGTH || /\s/.test(token)) {
    throw new Error("Enter a valid GitHub personal access token.");
  }
  return token;
}

export async function readStoredGithubToken(path = githubCredentialPath()) {
  try {
    return normalizeGithubToken(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function storedGithubCredentialStatus(path = githubCredentialPath()) {
  try {
    const details = await stat(path);
    const token = await readStoredGithubToken(path);
    return { configured: Boolean(token), token, updatedAt: details.mtime.toISOString() };
  } catch (error) {
    if (error.code === "ENOENT") return { configured: false, token: null, updatedAt: null };
    throw error;
  }
}

export async function saveStoredGithubToken(value, path = githubCredentialPath()) {
  const token = normalizeGithubToken(value);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${token}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  await rename(temporary, path);
  return { configured: true, updatedAt: (await stat(path)).mtime.toISOString() };
}

export async function removeStoredGithubToken(path = githubCredentialPath()) {
  try {
    await unlink(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export async function resolveGithubToken(explicitToken, env = process.env) {
  if (explicitToken) return normalizeGithubToken(explicitToken);
  const storedToken = await readStoredGithubToken(githubCredentialPath(env));
  if (storedToken) return storedToken;
  const environmentToken = env.GH_TOKEN || env.GITHUB_TOKEN;
  if (environmentToken) return normalizeGithubToken(environmentToken);
  return null;
}
