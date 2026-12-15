import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  githubCredentialPath,
  githubOrganizationForTargets,
  listConfiguredGithubOrganizations,
  migrateLegacyGithubToken,
  normalizeGithubToken,
  readStoredGithubToken,
  removeStoredGithubToken,
  saveStoredGithubToken,
  storedGithubCredentialStatus
} from "../lib/github-credentials.js";
import { ghRaw, withGithubOrganization } from "../lib/gh-client.js";
import { excludeRemovedOrganizations, markOrganizationRemoved, restoreRemovedOrganization } from "../lib/organization-registry.js";

const token = "github_pat_test_12345678901234567890";

test("GitHub credentials are stored privately and can be rotated or removed per organization", async () => {
  const directory = await mkdtemp(join(tmpdir(), "backlog-atlas-auth-"));
  const other = "github_pat_other_12345678901234567890";
  await saveStoredGithubToken("Org-A", token, directory);
  await saveStoredGithubToken("org-b", other, directory);
  assert.equal(await readStoredGithubToken("org-a", directory), token);
  assert.equal(await readStoredGithubToken("org-b", directory), other);
  assert.equal(await readStoredGithubToken("org-c", directory), null);
  assert.equal((await stat(githubCredentialPath("org-a", directory))).mode & 0o777, 0o600);
  const status = await storedGithubCredentialStatus("org-a", directory);
  assert.equal(status.configured, true);
  assert.equal("token" in status, false);
  assert.ok(status.updatedAt);
  await saveStoredGithubToken("org-a", `${token}_rotated`, directory);
  assert.equal(await readStoredGithubToken("org-a", directory), `${token}_rotated`);
  assert.equal(await removeStoredGithubToken("org-a", directory), true);
  assert.deepEqual(await storedGithubCredentialStatus("org-a", directory), { configured: false, updatedAt: null });
  assert.deepEqual(await listConfiguredGithubOrganizations(directory), ["org-b"]);
});

test("a previously UI-saved token is migrated once for one verified organization", async () => {
  const directory = await mkdtemp(join(tmpdir(), "backlog-atlas-auth-"));
  await writeFile(join(directory, "github-token"), token, { mode: 0o600 });
  const seen = [];
  const options = { directory, organizations: ["org-a"], verify: async (...args) => seen.push(args) };
  assert.equal(await migrateLegacyGithubToken(options), "org-a");
  assert.deepEqual(seen, [["org-a", token]]);
  assert.equal(await readStoredGithubToken("org-a", directory), token);
  assert.equal(await removeStoredGithubToken("org-a", directory), true);
  assert.equal(await migrateLegacyGithubToken(options), null);
  assert.equal(await readStoredGithubToken("org-a", directory), null);
});

test("a shared legacy credential never becomes a fallback on a multi-organization deployment", async () => {
  const directory = await mkdtemp(join(tmpdir(), "backlog-atlas-auth-"));
  await writeFile(join(directory, "github-token"), token);
  const verify = async () => assert.fail("Legacy token must not be checked for an ambiguous organization");
  assert.equal(await migrateLegacyGithubToken({ directory, organizations: ["org-a", "org-b"], verify }), null);
  assert.equal(await migrateLegacyGithubToken({ directory, organizations: ["org-a"], verify }), null);
  assert.deepEqual(await listConfiguredGithubOrganizations(directory), []);
});

test("a removed organization is hidden and cannot collect, even if an old credential or history remains", async () => {
  const directory = await mkdtemp(join(tmpdir(), "backlog-atlas-auth-"));
  await saveStoredGithubToken("org-a", token, directory);
  await saveStoredGithubToken("org-b", token, directory);
  await markOrganizationRemoved("ORG-A", directory);
  await markOrganizationRemoved("org-a", directory);
  assert.deepEqual(await excludeRemovedOrganizations(["Org-A", "org-b"], directory), ["org-b"]);
  assert.deepEqual(await listConfiguredGithubOrganizations(directory), ["org-b"]);
  assert.equal(await readStoredGithubToken("org-a", directory), null);
  assert.equal((await storedGithubCredentialStatus("org-a", directory)).configured, false);
  assert.equal(await readStoredGithubToken("org-b", directory), token);

  await removeStoredGithubToken("org-a", directory);
  await saveStoredGithubToken("org-a", `${token}_replacement`, directory);
  assert.equal(await readStoredGithubToken("org-a", directory), null);
  await restoreRemovedOrganization("org-a", directory);
  assert.equal(await readStoredGithubToken("org-a", directory), `${token}_replacement`);
  assert.deepEqual(await listConfiguredGithubOrganizations(directory), ["org-a", "org-b"]);
});

test("GitHub calls reject missing scoped tokens before starting the CLI", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backlog-atlas-auth-"));
  const changes = { DATA_DIR: directory, GH_TOKEN: token, GITHUB_TOKEN: token, GH_TOKEN_FILE: join(directory, "github-token") };
  for (const [name, value] of Object.entries(changes)) {
    const old = process.env[name];
    process.env[name] = value;
    t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
  }
  await writeFile(changes.GH_TOKEN_FILE, token);
  await assert.rejects(ghRaw(["api", "user"]), /organization is required/);
  await assert.rejects(withGithubOrganization("org-a", () => ghRaw(["api", "user"])), /No GitHub token is connected for org-a/);
});

test("collection cannot use one organization's token to target another organization's repository", () => {
  assert.equal(githubOrganizationForTargets("", ["Org-A/repo"]), "org-a");
  assert.equal(githubOrganizationForTargets("org-a", ["ORG-A/repo-a", "org-a/repo-b"]), "org-a");
  assert.throws(() => githubOrganizationForTargets("org-a", ["org-b/repo"]), /must belong/);
  assert.throws(() => githubCredentialPath("../org-b"), /valid GitHub login/);
});

test("credential validation rejects blank, short, and whitespace-bearing values", () => {
  for (const value of ["", "ghp_short", "github_pat_has whitespace_1234567890"]) {
    assert.throws(() => normalizeGithubToken(value), /valid GitHub personal access token/);
  }
});
