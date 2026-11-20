import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildTelegramAcknowledgementConfirmation,
  buildTelegramAcknowledgementExpired,
  buildTelegramOverallMessage,
  buildTelegramPriorityReminder,
  buildTelegramWarnDigest,
  normalizeTelegramConfig,
  normalizeTelegramUsername,
  readStoredTelegramConfig,
  saveStoredTelegramConfig,
  sendTelegramMessage,
  storedTelegramStatus,
  verifyTelegramConfig
} from "../lib/telegram.mjs";

const config = { botToken: "123456789:abcdefghijklmnopqrstuvwxyz_ABCDEFGH", chatId: "-1001234567890" };

test("normalizes Telegram bot credentials and target chats", () => {
  assert.deepEqual(normalizeTelegramConfig(config), { ...config, botUsername: null, chatTitle: null });
  assert.equal(normalizeTelegramConfig({ ...config, chatId: "@backlog_team" }).chatId, "@backlog_team");
  assert.throws(() => normalizeTelegramConfig({ ...config, botToken: "not-a-token" }), /@BotFather/);
  assert.throws(() => normalizeTelegramConfig({ ...config, chatId: "team chat" }), /chat ID/);
});

test("normalizes optional Telegram usernames used for mentions", () => {
  assert.equal(normalizeTelegramUsername("@alice_ops"), "alice_ops");
  assert.equal(normalizeTelegramUsername(""), null);
  assert.throws(() => normalizeTelegramUsername("bad name"), /5–32/);
  assert.throws(() => normalizeTelegramUsername("12345"), /start with a letter/);
});

test("stores the token privately while exposing only safe status fields", async () => {
  const directory = await mkdtemp(join(tmpdir(), "backlog-atlas-telegram-"));
  await chmod(directory, 0o700);
  const path = join(directory, "telegram.json");
  await saveStoredTelegramConfig({ ...config, botUsername: "backlog_bot", chatTitle: "Ops" }, path);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await readStoredTelegramConfig(path)).botToken, config.botToken);
  const status = await storedTelegramStatus(path);
  assert.equal(status.botUsername, "backlog_bot");
  assert.equal(status.chatTitle, "Ops");
  assert.doesNotMatch(JSON.stringify(status), /abcdefghijklmnopqrstuvwxyz/);
  assert.match(await readFile(path, "utf8"), /abcdefghijklmnopqrstuvwxyz/);
});

test("verifies both the bot token and configured chat without sending", async () => {
  const methods = [];
  const fetchImpl = async (url, options) => {
    methods.push({ url: String(url), body: JSON.parse(options.body) });
    if (String(url).endsWith("/getMe")) return Response.json({ ok: true, result: { id: 7, username: "backlog_bot", first_name: "Backlog" } });
    return Response.json({ ok: true, result: { id: -1001234567890, title: "Ops", type: "supergroup" } });
  };
  const verified = await verifyTelegramConfig(config, { fetchImpl, maximumAttempts: 1 });
  assert.equal(verified.config.botUsername, "backlog_bot");
  assert.equal(verified.config.chatTitle, "Ops");
  assert.equal(methods.length, 2);
  assert.deepEqual(methods[1].body, { chat_id: config.chatId });
});

test("sends bounded HTML messages and retries Telegram rate limits", async () => {
  let attempts = 0;
  const delays = [];
  let sentBody;
  const fetchImpl = async (_url, options) => {
    attempts += 1;
    sentBody = JSON.parse(options.body);
    if (attempts === 1) return Response.json({ ok: false, description: "Too Many Requests", parameters: { retry_after: 2 } }, { status: 429 });
    return Response.json({ ok: true, result: { message_id: 42 } });
  };
  const result = await sendTelegramMessage(config, "<b>Reminder</b>", {
    fetchImpl, maximumAttempts: 2, minimumIntervalMs: 0, delayImpl: async (milliseconds) => delays.push(milliseconds)
  });
  assert.equal(result.message_id, 42);
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [2000]);
  assert.equal(sentBody.chat_id, config.chatId);
  assert.equal(sentBody.parse_mode, "HTML");
});

test("renders grounded Telegram overall and priority messages with dashboard buttons", () => {
  const backlog = {
    org: "example", generatedAt: "2026-09-03T03:00:00Z",
    summary: { totalActions: 3, neglectScore: 93, nukeActions: 1, criticalActions: 1, newActions: 1, ghostActions: 1 },
    people: [{ id: "alice", login: "alice", name: "Alice <Admin>", neglectScore: 60, items: [
      { level: "nuke", repository: "example/api", number: 4, age: 100, score: 60, url: "https://github.com/example/api/issues/4" }
    ] }]
  };
  const recipients = [{ githubLogin: "alice", telegramUsername: "alice_ops", enabled: true }];
  const overall = buildTelegramOverallMessage(backlog, null, {
    dashboardUrl: "https://backlog.example.com", timezone: "Asia/Ho_Chi_Minh", recipients
  });
  assert.match(overall.text, /Overall report/);
  assert.match(overall.text, /Alice &lt;Admin&gt;/);
  assert.match(overall.text, /@alice_ops/);
  assert.equal(overall.replyMarkup.inline_keyboard[0][0].url, "https://backlog.example.com/");
  const reminder = buildTelegramPriorityReminder(
    { person: backlog.people[0], item: { ...backlog.people[0].items[0], title: "Fix <escape>" } },
    {
      dashboardUrl: "https://backlog.example.com",
      telegramUsername: "@alice_ops",
      acknowledgementUrl: "https://backlog.example.com/acknowledge?token=signed"
    }
  );
  assert.match(reminder.text, /Priority backlog reminder · NUKE/);
  assert.match(reminder.text, /Owner: @alice_ops/);
  assert.doesNotMatch(reminder.text, /<escape>/);
  assert.equal(reminder.replyMarkup.inline_keyboard[0][0].text, "Acknowledge for 24h");
  assert.match(reminder.replyMarkup.inline_keyboard[0][0].url, /acknowledge\?token=signed$/);
  assert.match(reminder.replyMarkup.inline_keyboard[1][0].url, /\?person=alice$/);
  const warn = buildTelegramWarnDigest(backlog, [{
    person: backlog.people[0],
    item: { ...backlog.people[0].items[0], level: "warn", age: 8, score: 8, title: "Warn item" }
  }], { recipients, dashboardUrl: "https://backlog.example.com" });
  assert.match(warn.text, /WARN backlog digest/);
  assert.match(warn.text, /@alice_ops/);
  assert.equal(warn.replyMarkup.inline_keyboard[0][0].url, "https://backlog.example.com/");
});

test("renders a Telegram acknowledgement confirmation for the mapped owner", () => {
  const message = buildTelegramAcknowledgementConfirmation({
    githubLogin: "alice", repository: "example/api", number: 42, severity: "nuke"
  }, { snoozedUntil: "2026-09-05T04:00:00Z" }, {
    telegramUsername: "alice_ops", timezone: "Asia/Ho_Chi_Minh"
  });
  assert.match(message.text, /Reminder acknowledged for 24h/);
  assert.match(message.text, /@alice_ops/);
  assert.match(message.text, /2026-09-05 11:00 Asia\/Ho_Chi_Minh/);
});

test("renders a Telegram unresolved acknowledgement-expiry notice", () => {
  const message = buildTelegramAcknowledgementExpired({
    person: { login: "alice" },
    item: { repository: "example/api", number: 42, level: "crit", age: 31, score: 25, url: "https://github.com/example/api/issues/42" }
  }, { snoozedUntil: "2026-09-05T04:00:00Z" }, {
    telegramUsername: "alice_ops", timezone: "Asia/Ho_Chi_Minh"
  });
  assert.match(message.text, /Acknowledgement expired · CRIT still unresolved/);
  assert.match(message.text, /@alice_ops/);
  assert.match(message.text, /Priority reminders are active again/);
});
