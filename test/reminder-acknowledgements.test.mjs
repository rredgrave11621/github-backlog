import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createAcknowledgementUrl,
  loadAcknowledgementSecret,
  signAcknowledgementToken,
  verifyAcknowledgementToken
} from "../lib/reminder-acknowledgements.mjs";

const item = {
  org: "example",
  actionKey: "alice:example/api:issue:42",
  githubLogin: "alice",
  repository: "example/api",
  kind: "issue",
  number: 42,
  title: "Resolve the old issue"
};

test("signs exact reminder evidence and rejects tampered or expired links", () => {
  const referenceTime = new Date("2026-09-04T04:00:00Z");
  const token = signAcknowledgementToken(item, "test-secret", { referenceTime, tokenHours: 1 });
  assert.deepEqual(verifyAcknowledgementToken(token, "test-secret", { referenceTime }), {
    v: 1, ...item, iat: 1788494400, exp: 1788498000
  });
  assert.throws(() => verifyAcknowledgementToken(`${token}x`, "test-secret", { referenceTime }), /invalid/);
  assert.throws(() => verifyAcknowledgementToken(token, "test-secret", {
    referenceTime: new Date("2026-09-04T05:00:01Z")
  }), /expired/);
});

test("creates one private persisted secret and a signed dashboard URL", async () => {
  const directory = await mkdtemp(join(tmpdir(), "backlog-ack-test-"));
  const path = join(directory, "secret");
  const first = await loadAcknowledgementSecret(path, {});
  const second = await loadAcknowledgementSecret(path, {});
  assert.equal(first, second);
  assert.equal((await readFile(path, "utf8")).trim(), first);
  const url = new URL(await createAcknowledgementUrl("http://10.0.0.4:4173/", item, {
    secret: first,
    referenceTime: new Date("2026-09-04T04:00:00Z")
  }));
  assert.equal(url.origin, "http://10.0.0.4:4173");
  assert.equal(url.pathname, "/acknowledge");
  assert.equal(verifyAcknowledgementToken(url.searchParams.get("token"), first, {
    referenceTime: new Date("2026-09-04T04:00:00Z")
  }).actionKey, item.actionKey);
});
