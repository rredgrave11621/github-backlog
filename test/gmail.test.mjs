import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildGmailAcknowledgementConfirmation,
  buildGmailAcknowledgementExpired,
  buildGmailOverallMessage,
  buildGmailPriorityReminder,
  buildGmailWarnDigest,
  normalizeGmailConfig,
  readStoredGmailConfig,
  saveStoredGmailConfig,
  sendGmailMessage,
  storedGmailStatus,
  verifyGmailConfig
} from "../lib/gmail.mjs";

const config = {
  senderEmail: "Backlog.Bot@Example.com",
  appPassword: "abcd efgh ijkl mnop",
  recipientEmail: "Engineering@Example.com"
};

function fakeTransport({ verifyError = null } = {}) {
  const calls = [];
  let closed = false;
  const createTransportImpl = (options) => ({
    async verify() {
      calls.push({ kind: "verify", options });
      if (verifyError) throw verifyError;
      return true;
    },
    async sendMail(message) {
      calls.push({ kind: "send", options, message });
      return { messageId: "gmail-message-7", accepted: [message.to] };
    },
    close() { closed = true; }
  });
  return { calls, createTransportImpl, get closed() { return closed; } };
}

test("normalizes Gmail addresses and the spaced Google App Password", () => {
  assert.deepEqual(normalizeGmailConfig(config), {
    senderEmail: "backlog.bot@example.com", appPassword: "abcdefghijklmnop", recipientEmail: "engineering@example.com"
  });
  assert.throws(() => normalizeGmailConfig({ ...config, senderEmail: "bad address" }), /Google account/);
  assert.throws(() => normalizeGmailConfig({ ...config, appPassword: "normal-password" }), /16-character/);
});

test("stores the Gmail App Password privately and never exposes it in status", async () => {
  const directory = await mkdtemp(join(tmpdir(), "backlog-atlas-gmail-"));
  await chmod(directory, 0o700);
  const path = join(directory, "gmail.json");
  await saveStoredGmailConfig(config, path);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await readStoredGmailConfig(path)).appPassword, "abcdefghijklmnop");
  const status = await storedGmailStatus(path);
  assert.equal(status.senderEmail, "backlog.bot@example.com");
  assert.equal(status.recipientEmail, "engineering@example.com");
  assert.doesNotMatch(JSON.stringify(status), /abcdefghijklmnop/);
  assert.match(await readFile(path, "utf8"), /abcdefghijklmnop/);
});

test("verifies Gmail SMTP without sending an email", async () => {
  const transport = fakeTransport();
  const verified = await verifyGmailConfig(config, { createTransportImpl: transport.createTransportImpl });
  assert.equal(verified.senderEmail, "backlog.bot@example.com");
  assert.equal(transport.calls.length, 1);
  assert.equal(transport.calls[0].kind, "verify");
  assert.equal(transport.calls[0].options.service, "gmail");
  assert.equal(transport.closed, true);
});

test("sends bounded Gmail messages to the configured recipient", async () => {
  const transport = fakeTransport();
  const result = await sendGmailMessage(config, {
    subject: "Connection\r\ntest", text: "Plain text", html: "<b>HTML</b>"
  }, { createTransportImpl: transport.createTransportImpl });
  assert.equal(result.messageId, "gmail-message-7");
  const sent = transport.calls[0];
  assert.equal(sent.message.to, "engineering@example.com");
  assert.equal(sent.message.from.address, "backlog.bot@example.com");
  assert.equal(sent.message.subject, "Connection test");
  assert.equal(transport.closed, true);
});

const backlog = {
  org: "example", generatedAt: "2026-09-03T03:00:00Z",
  summary: { totalActions: 4, neglectScore: 118, nukeActions: 1, criticalActions: 1, newActions: 1, ghostActions: 1 },
  people: [{ id: "alice", login: "alice", neglectScore: 60, items: [{
    level: "nuke", repository: "example/api", number: 4, age: 100, score: 60,
    title: "Fix <unsafe>", url: "https://github.com/example/api/issues/4"
  }] }]
};

test("renders grounded Gmail overall, priority, WARN, and acknowledgement messages", () => {
  const overall = buildGmailOverallMessage(backlog, {
    summary: { runsInCi: 2, presentButNotRunning: 3, noTests: 4 }
  }, { dashboardUrl: "https://backlog.example.com", timezone: "Asia/Ho_Chi_Minh" });
  assert.match(overall.subject, /example overall report/);
  assert.match(overall.text, /Runs in CI|runs in CI/);
  assert.match(overall.html, /Neglect leaderboard/);
  assert.doesNotMatch(overall.html, /Fix <unsafe>/);

  const selected = { person: backlog.people[0], item: backlog.people[0].items[0] };
  const priority = buildGmailPriorityReminder(selected, {
    dashboardUrl: "https://backlog.example.com", acknowledgementUrl: "https://backlog.example.com/acknowledge?token=signed"
  });
  assert.match(priority.subject, /NUKE/);
  assert.match(priority.html, /Acknowledge for 24h/);
  assert.doesNotMatch(priority.html, /Fix <unsafe>/);

  const warn = buildGmailWarnDigest(backlog, [selected], { dashboardUrl: "https://backlog.example.com" });
  assert.match(warn.subject, /WARN/);
  assert.match(warn.text, /example\/api#4/);

  const confirmation = buildGmailAcknowledgementConfirmation({
    githubLogin: "alice", repository: "example/api", number: 4
  }, { snoozedUntil: "2026-09-05T04:00:00Z" }, { timezone: "Asia/Ho_Chi_Minh" });
  assert.match(confirmation.text, /acknowledged for 24h/i);

  const expired = buildGmailAcknowledgementExpired(selected, {
    snoozedUntil: "2026-09-05T04:00:00Z"
  }, { timezone: "Asia/Ho_Chi_Minh" });
  assert.match(expired.subject, /NUKE unresolved/);
  assert.match(expired.text, /Priority reminders are active again/);
});
