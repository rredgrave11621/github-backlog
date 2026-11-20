import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  normalizeGithubToken,
  readStoredGithubToken,
  removeStoredGithubToken,
  resolveGithubToken,
  saveStoredGithubToken,
  storedGithubCredentialStatus
} from "../lib/github-credentials.mjs";

const token = "github_pat_test_12345678901234567890";

test("dashboard GitHub credentials are stored privately and can be removed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "backlog-atlas-auth-"));
  const path = join(directory, "github-token");
  await saveStoredGithubToken(token, path);
  assert.equal(await readStoredGithubToken(path), token);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const status = await storedGithubCredentialStatus(path);
  assert.equal(status.configured, true);
  assert.equal(status.token, token);
  assert.ok(status.updatedAt);
  assert.equal(await removeStoredGithubToken(path), true);
  assert.deepEqual(await storedGithubCredentialStatus(path), { configured: false, token: null, updatedAt: null });
});

test("dashboard credential takes precedence so the UI can rotate an environment token", async () => {
  const directory = await mkdtemp(join(tmpdir(), "backlog-atlas-auth-"));
  const path = join(directory, "github-token");
  await saveStoredGithubToken(token, path);
  assert.equal(await resolveGithubToken(null, { GH_TOKEN: "ghp_environment_123456789012345", GH_TOKEN_FILE: path }), token);
});

test("credential validation rejects blank, short, and whitespace-bearing values", () => {
  for (const value of ["", "ghp_short", "github_pat_has whitespace_1234567890"]) {
    assert.throws(() => normalizeGithubToken(value), /valid GitHub personal access token/);
  }
});
