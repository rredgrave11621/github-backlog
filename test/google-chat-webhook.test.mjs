import test from "node:test";
import assert from "node:assert/strict";
import {
  buildGoogleChatAcknowledgementCard,
  buildGoogleChatAcknowledgementConfirmation,
  buildGoogleChatAcknowledgementExpired,
  buildGoogleChatLeaderboardMessage,
  buildGoogleChatPersonMessage,
  buildGoogleChatPriorityReminder,
  buildGoogleChatRootMessage,
  buildGoogleChatWarnDigest,
  normalizeChatUserId,
  normalizeGoogleChatWebhook,
  postGoogleChatMessage
} from "../lib/google-chat-webhook.mjs";

const webhook = "https://chat.googleapis.com/v1/spaces/AAAA/messages?key=public-key&token=private-token";

test("accepts only scoped Google Chat incoming webhook URLs", () => {
  assert.equal(normalizeGoogleChatWebhook(webhook), webhook);
  assert.throws(() => normalizeGoogleChatWebhook("https://example.test/hook?key=a&token=b"), /chat.googleapis.com/);
  assert.throws(() => normalizeGoogleChatWebhook("https://chat.googleapis.com/v1/spaces/AAAA/messages?key=a"), /key and token/);
});

test("normalizes numeric Google Chat user resource IDs", () => {
  assert.equal(normalizeChatUserId("users/123456789"), "123456789");
  assert.throws(() => normalizeChatUserId("person@example.com"), /6–64 digits/);
});

test("renders a grounded summary and a bounded per-person mention", () => {
  const backlog = {
    org: "example", generatedAt: "2026-08-28T07:10:52.075Z",
    summary: { totalActions: 4, neglectScore: 118, nukeActions: 1, criticalActions: 1, newActions: 1, ghostActions: 1 }
  };
  const root = buildGoogleChatRootMessage(backlog, { summary: { runsInCi: 2, presentButNotRunning: 3, noTests: 4 } });
  assert.match(root, /🟠 Tests present, not running: \*3\*/);
  assert.match(root, /🟡 WARN \*1\*/);
  assert.match(root, /2026-08-28 14:10 Asia\/Ho_Chi_Minh/);
  assert.match(
    buildGoogleChatRootMessage(backlog, null, { timezone: "America/New_York" }),
    /2026-08-28 03:10 America\/New_York/
  );
  assert.match(buildGoogleChatRootMessage(backlog, null, { includesPersonReplies: false }), /Overall summary only/);
  assert.match(
    buildGoogleChatRootMessage(backlog, null, { dashboardUrl: "https://backlog.example.com/" }),
    /🔗 <https:\/\/backlog\.example\.com\|Open Backlog Atlas dashboard>/
  );
  assert.doesNotMatch(buildGoogleChatRootMessage(backlog, null, { dashboardUrl: "javascript:alert(1)" }), /javascript:/);
  const message = buildGoogleChatPersonMessage({
    login: "alice", neglectScore: 105,
    items: [{ level: "nuke", ghost: true, repository: "example/api", number: 42, age: 146, score: 105, title: "Ship <unsafe>", url: "https://github.com/example/api/pull/42" }]
  }, "123456789");
  assert.match(message, /^<users\/123456789>/);
  assert.match(message, /NUKE · GHOST/);
  assert.match(message, /example\/api#42/);
  assert.doesNotMatch(message, /<unsafe>/);
});

test("ranks the top three humans and grounds each English roast in their worst item", () => {
  const person = (login, score, age, level = "warn") => ({
    id: login, login, name: login.toUpperCase(), neglectScore: score,
    items: [{ repository: "example/api", number: score, title: `${login} stale item`, url: `https://github.com/example/api/issues/${score}`, score, age, level, ghost: login === "alice" }]
  });
  const message = buildGoogleChatLeaderboardMessage({
    people: [
      person("carol", 25, 30, "crit"), person("alice", 105, 146, "nuke"), person("bob", 60, 90, "nuke"), person("dave", 8, 7),
      { id: "unassigned", login: "unassigned", neglectScore: 999, items: [{ score: 999, age: 999 }] }
    ]
  });
  assert.ok(message.indexOf("@alice") < message.indexOf("@bob"));
  assert.ok(message.indexOf("@bob") < message.indexOf("@carol"));
  assert.doesNotMatch(message, /@dave|@unassigned/);
  assert.match(message, /example\/api#105/);
  assert.match(message, /NUKE · GHOST/);
  assert.match(message, /Top spot secured/);
  assert.doesNotMatch(message, /VI:/);
});

test("renders one grounded English CRIT or NUKE reminder", () => {
  const message = buildGoogleChatPriorityReminder({
    person: { id: "alice", login: "alice" },
    item: { level: "nuke", repository: "example/api", number: 42, age: 146, score: 105, title: "Ship the fix", url: "https://github.com/example/api/pull/42" }
  }, {
    chatUserId: "123456789",
    dashboardUrl: "https://backlog.example.com",
    acknowledgementUrl: "http://10.98.98.9:4173/acknowledge?token=signed"
  });
  assert.match(message, /Priority backlog reminder · NUKE/);
  assert.match(message, /<users\/123456789>/);
  assert.match(message, /example\/api#42/);
  assert.match(message, /146 days/);
  assert.match(message, /institutional memory/);
  assert.match(message, /<http:\/\/10\.98\.98\.9:4173\/acknowledge\?token=signed\|Acknowledge for 24h>/);
  assert.doesNotMatch(message, /VI:/);
});

test("renders and posts a Google Chat open-link acknowledgement button", async () => {
  const cardsV2 = buildGoogleChatAcknowledgementCard("https://backlog.example.com/acknowledge?token=signed");
  assert.equal(cardsV2[0].card.sections[0].widgets[0].buttonList.buttons[0].text, "Acknowledge for 24h");
  assert.equal(cardsV2[0].card.sections[0].widgets[0].buttonList.buttons[0].onClick.openLink.url,
    "https://backlog.example.com/acknowledge?token=signed");
  let payload;
  await postGoogleChatMessage({
    webhook,
    text: "priority reminder",
    cardsV2,
    minimumIntervalMs: 0,
    fetchImpl: async (_url, options) => {
      payload = JSON.parse(options.body);
      return new Response(JSON.stringify({ name: "spaces/AAAA/messages/ack" }), { status: 200 });
    }
  });
  assert.deepEqual(payload.cardsV2, cardsV2);
  assert.deepEqual(buildGoogleChatAcknowledgementCard("http://10.98.98.9:4173/acknowledge?token=signed"), []);
});

test("renders an acknowledgement confirmation for the mapped owner", () => {
  const message = buildGoogleChatAcknowledgementConfirmation({
    githubLogin: "alice", repository: "example/api", number: 42, severity: "nuke"
  }, { snoozedUntil: "2026-09-05T04:00:00Z" }, {
    chatUserId: "123456789", timezone: "Asia/Ho_Chi_Minh"
  });
  assert.match(message, /Reminder acknowledged for 24h/);
  assert.match(message, /<users\/123456789>/);
  assert.match(message, /2026-09-05 11:00 Asia\/Ho_Chi_Minh/);
});

test("renders an unresolved acknowledgement-expiry notice", () => {
  const message = buildGoogleChatAcknowledgementExpired({
    person: { login: "alice" },
    item: { repository: "example/api", number: 42, level: "nuke", age: 120, score: 60, url: "https://github.com/example/api/issues/42" }
  }, { snoozedUntil: "2026-09-05T04:00:00Z" }, {
    chatUserId: "123456789", timezone: "Asia/Ho_Chi_Minh"
  });
  assert.match(message, /Acknowledgement expired · NUKE still unresolved/);
  assert.match(message, /<users\/123456789>/);
  assert.match(message, /Priority reminders are active again/);
});

test("renders a bounded WARN digest with mapped owners", () => {
  const message = buildGoogleChatWarnDigest({ org: "example" }, [{
    person: { login: "alice" },
    item: { repository: "example/api", number: 7, age: 12, score: 8, title: "Please answer", url: "https://github.com/example/api/issues/7" }
  }], { recipients: [{ githubLogin: "alice", chatUserId: "123456789", enabled: true }], dashboardUrl: "https://backlog.example.com" });
  assert.match(message, /WARN backlog digest/);
  assert.match(message, /<users\/123456789>/);
  assert.match(message, /example\/api#7/);
});

test("posts replies into a stable webhook thread without exposing secrets in the payload", async () => {
  let request;
  const fetchImpl = async (url, options) => {
    request = { url: String(url), options };
    return new Response(JSON.stringify({ name: "spaces/AAAA/messages/one" }), { status: 200 });
  };
  const result = await postGoogleChatMessage({ webhook, text: "hello", threadKey: "weekly-1", reply: true, fetchImpl, minimumIntervalMs: 0 });
  assert.equal(result.name, "spaces/AAAA/messages/one");
  assert.match(request.url, /messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD/);
  assert.deepEqual(JSON.parse(request.options.body), { text: "hello", thread: { threadKey: "weekly-1" } });
  assert.doesNotMatch(request.options.body, /private-token/);
});

test("posts a standalone message when no thread key is supplied", async () => {
  let request;
  const fetchImpl = async (url, options) => {
    request = { url: String(url), options };
    return new Response(JSON.stringify({ name: "spaces/AAAA/messages/standalone" }), { status: 200 });
  };
  await postGoogleChatMessage({ webhook, text: "individual reminder", fetchImpl, minimumIntervalMs: 0 });
  assert.doesNotMatch(request.url, /messageReplyOption/);
  assert.deepEqual(JSON.parse(request.options.body), { text: "individual reminder" });
});

test("backs off and retries a quota response", async () => {
  let attempts = 0;
  const delays = [];
  const fetchImpl = async () => {
    attempts += 1;
    if (attempts === 1) return new Response("quota", { status: 429, headers: { "Retry-After": "0" } });
    return new Response(JSON.stringify({ name: "spaces/AAAA/messages/retried" }), { status: 200 });
  };
  const result = await postGoogleChatMessage({
    webhook,
    text: "retry",
    threadKey: "retry-1",
    fetchImpl,
    maximumAttempts: 2,
    minimumIntervalMs: 0,
    delayImpl: async (milliseconds) => delays.push(milliseconds)
  });
  assert.equal(result.name, "spaces/AAAA/messages/retried");
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [1000]);
});
