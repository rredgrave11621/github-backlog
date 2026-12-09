import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildGmailManagerSummaryMessage,
  buildGmailPersonBacklogMessage,
  normalizeGmailConfig,
  readStoredGmailConfig,
  resolveGmailConfigUpdate,
  saveStoredGmailConfig,
  selectHighestBacklogPerson,
  sendGmailMessage,
  storedGmailStatus,
  verifyGmailConfig
} from "../lib/gmail.js";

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

test("updates only the sample recipient without asking for the stored App Password again", () => {
  const current = normalizeGmailConfig(config);
  assert.deepEqual(resolveGmailConfigUpdate({
    senderEmail: "backlog.bot@example.com",
    recipientEmail: "new-recipient@example.com"
  }, current), {
    config: { ...current, recipientEmail: "new-recipient@example.com" },
    credentialsChanged: false
  });
  assert.throws(() => resolveGmailConfigUpdate({
    senderEmail: "another-sender@example.com",
    recipientEmail: "new-recipient@example.com"
  }, current), /App Password when changing the sender/);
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

test("can send a weekly personal report to its mapped work email without changing config", async () => {
  const transport = fakeTransport();
  await sendGmailMessage(config, {
    subject: "Weekly backlog", text: "Plain text", html: "<b>HTML</b>"
  }, { recipientEmail: "Alice.Ops@Company.com", createTransportImpl: transport.createTransportImpl });
  assert.equal(transport.calls[0].message.to, "alice.ops@company.com");
  assert.equal(normalizeGmailConfig(config).recipientEmail, "engineering@example.com");
});

const backlog = {
  org: "example", generatedAt: "2026-09-03T03:00:00Z",
  summary: { totalActions: 4, neglectScore: 118, nukeActions: 1, criticalActions: 1, newActions: 1, ghostActions: 1 },
  people: [{ id: "alice", login: "alice", neglectScore: 60, items: [{
    level: "nuke", repository: "example/api", number: 4, age: 100, score: 60,
    title: "Fix <unsafe>", url: "https://github.com/example/api/issues/4"
  }] }]
};

test("selects the highest action count deterministically and renders only that person's backlog", () => {
  const report = {
    ...backlog,
    people: [
      backlog.people[0],
      {
        id: "bob", login: "bob", neglectScore: 217,
        items: [
          { kind: "issue", level: "warn", repository: "example/web", number: 8, age: 10, score: 8, title: "Warn detail stays hidden", url: "https://github.com/example/web/issues/8" },
          { kind: "review", level: "new", repository: "example/api", number: 9, age: 2, score: 0, title: "New detail stays hidden", url: "https://github.com/example/api/pull/9" },
          { kind: "pull", level: "nuke", repository: "example/core", number: 10, age: 100, score: 60, title: "Lower-ranked nuke", url: "https://github.com/example/core/pull/10" },
          { kind: "pull", level: "crit", repository: "example/api", number: 11, age: 40, score: 44, title: "Critical priority", url: "https://github.com/example/api/pull/11" },
          { kind: "issue", level: "nuke", repository: "example/core", number: 12, age: 120, score: 105, ghost: true, title: "Highest-ranked nuke <unsafe>", url: "https://github.com/example/core/issues/12" }
        ]
      }
    ]
  };
  const person = selectHighestBacklogPerson(report);
  assert.equal(person.login, "bob");
  const message = buildGmailPersonBacklogMessage(report, person, {
    dashboardUrl: "https://backlog.example.com", timezone: "Asia/Ho_Chi_Minh", sample: true
  });
  assert.equal(message.subject, "[Backlog Atlas] SAMPLE · Personal Report 03/09/2026");
  assert.match(message.text, /Assigned issues: 2/);
  assert.match(message.text, /Pending review requests: 1/);
  assert.match(message.text, /NUKE 2 \| CRIT 1 \| WARN 1 \| NEW 1/);
  assert.ok(message.text.indexOf("example/core#12") < message.text.indexOf("example/core#10"));
  assert.ok(message.text.indexOf("example/core#10") < message.text.indexOf("example/api#11"));
  assert.match(message.html, /personal report card/);
  assert.match(message.text, /Personal dashboard: https:\/\/backlog\.example\.com\/members\?org=example&person=bob/);
  assert.match(message.html, /href="https:\/\/backlog\.example\.com\/members\?org=example&amp;person=bob"[^>]*>Open personal dashboard<\/a>/);
  assert.match(message.html, /example\/core#12/);
  assert.match(message.html, /example\/api#11/);
  assert.doesNotMatch(message.html, /example\/web#8/);
  assert.doesNotMatch(message.html, /example\/api#9/);
  assert.doesNotMatch(message.html, /<unsafe>/);
  assert.match(message.html, /Highest-ranked nuke &lt;unsafe&gt;/);
  assert.doesNotMatch(message.text, /example\/api#4/);
});

test("renders the manager summary as a score ranking with only one top item per member", () => {
  const report = {
    ...backlog,
    people: [
      {
        ...backlog.people[0],
        items: [
          ...backlog.people[0].items,
          { level: "warn", repository: "example/api", number: 5, age: 10, score: 8, title: "Alice lower item", url: "https://github.com/example/api/issues/5" }
        ]
      },
      {
        id: "bob", login: "bob", neglectScore: 120,
        items: [
          { level: "nuke", repository: "example/web", number: 8, age: 130, score: 105, ghost: true, title: "Bob top <unsafe>", url: "https://github.com/example/web/issues/8" },
          { level: "crit", repository: "example/web", number: 9, age: 40, score: 15, title: "Bob lower item", url: "https://github.com/example/web/issues/9" }
        ]
      },
      { id: "unassigned", login: "unassigned", neglectScore: 999, items: [{ level: "nuke", score: 999 }] }
    ]
  };
  const message = buildGmailManagerSummaryMessage(report, {
    dashboardUrl: "https://backlog.example.com", timezone: "Asia/Ho_Chi_Minh", sample: true
  });
  assert.equal(message.memberCount, 2);
  assert.equal(message.actionCount, 4);
  assert.equal(message.subject, "[Backlog Atlas] SAMPLE · Report 03/09/2026");
  assert.ok(message.text.indexOf("@bob") < message.text.indexOf("@alice"));
  assert.match(message.text, /example\/web#8/);
  assert.match(message.text, /example\/api#4/);
  assert.doesNotMatch(message.text, /example\/web#9/);
  assert.doesNotMatch(message.text, /example\/api#5/);
  assert.doesNotMatch(message.text, /@unassigned/);
  assert.doesNotMatch(message.html, /<unsafe>/);
  assert.match(message.html, /Bob top &lt;unsafe&gt;/);
  assert.match(message.html, /border-left:4px solid #e11d48/);
  assert.match(message.html, /background:#fff1f3/);
  assert.match(message.html, /background:#9f1239;color:#fff/);
  assert.match(message.text, /Organization dashboard: https:\/\/backlog\.example\.com\/backlog\?org=example/);
  assert.match(message.html, /href="https:\/\/backlog\.example\.com\/backlog\?org=example"[^>]*>Open organization backlog<\/a>/);
  assert.match(message.html, /href="https:\/\/backlog\.example\.com\/members\?org=example&amp;person=bob"[^>]*>@bob<\/a>/);
});

test("email report links retain an internal base path and drop stale query parameters", () => {
  const message = buildGmailPersonBacklogMessage(backlog, backlog.people[0], {
    dashboardUrl: "http://backlog.example.com:4173/atlas/?org=another#old"
  });
  assert.match(message.text, /Personal dashboard: http:\/\/backlog\.example\.com:4173\/atlas\/members\?org=example&person=alice$/);
  const noDashboard = buildGmailManagerSummaryMessage(backlog, { dashboardUrl: "javascript:alert(1)" });
  assert.doesNotMatch(noDashboard.html, /Open organization backlog|href="javascript:/);
  assert.doesNotMatch(noDashboard.text, /Organization dashboard:/);
});

test("renders an all-clear personal report for a manager with no open actions", () => {
  const message = buildGmailPersonBacklogMessage(backlog, {
    id: "manager", login: "manager", neglectScore: 0, items: []
  }, { dashboardUrl: "https://backlog.example.com" });
  assert.equal(message.subject, "[Backlog Atlas] Personal Report 03/09/2026");
  assert.match(message.text, /Open actions: 0/);
  assert.match(message.text, /Authored pull requests: 0/);
  assert.match(message.html, /All clear — no open backlog actions/);
});
