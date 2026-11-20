import { setTimeout as delay } from "node:timers/promises";
import { closeMariaDbPool } from "../lib/mariadb.mjs";
import { loadDeliveryScheduleFromMariaDb, listOrganizationsFromMariaDb } from "../lib/mariadb-report-store.mjs";
import {
  claimGoogleChatDelivery,
  completeGoogleChatDelivery,
  listGoogleChatRecipients,
  recordGoogleChatMessage
} from "../lib/google-chat-delivery-store.mjs";
import {
  buildGoogleChatAcknowledgementExpired,
  buildGoogleChatLeaderboardMessage,
  buildGoogleChatAcknowledgementCard,
  buildGoogleChatPersonMessage,
  buildGoogleChatPriorityReminder,
  buildGoogleChatRootMessage,
  buildGoogleChatWarnDigest,
  postGoogleChatMessage,
  readStoredGoogleChatWebhook
} from "../lib/google-chat-webhook.mjs";
import {
  buildTelegramAcknowledgementExpired,
  buildTelegramOverallMessage,
  buildTelegramPriorityReminder,
  buildTelegramWarnDigest,
  readStoredTelegramConfig,
  sendTelegramMessage
} from "../lib/telegram.mjs";
import {
  buildGmailAcknowledgementExpired,
  buildGmailOverallMessage,
  buildGmailPriorityReminder,
  buildGmailWarnDigest,
  readStoredGmailConfig,
  sendGmailMessage
} from "../lib/gmail.mjs";
import { scheduleSlot } from "../lib/delivery-schedule.mjs";
import {
  duePriorityReminder,
  dueWarnDigest,
  findPriorityAction,
  globalReminderIntervalMinutes,
  isReminderWorkWindow,
  selectPriorityReminder,
  warnDigestItems
} from "../lib/priority-reminders.mjs";
import {
  claimExpiredReminderAcknowledgement,
  completeExpiredReminderAcknowledgement,
  loadPriorityReminderHistory,
  recordPriorityReminderEvent
} from "../lib/priority-reminder-store.mjs";
import { createAcknowledgementUrl } from "../lib/reminder-acknowledgements.mjs";
import { loadLatestSnapshot } from "../lib/snapshot-store.mjs";
import { loadLatestTestHealth } from "../lib/repo-test-health-store.mjs";

const pollSeconds = Math.max(15, Number(process.env.NOTIFICATION_POLL_SECONDS || process.env.GOOGLE_CHAT_POLL_SECONDS || 30));
const maximumSnapshotAgeMinutes = Math.max(15, Number(process.env.NOTIFICATION_MAX_SNAPSHOT_AGE_MINUTES || process.env.GOOGLE_CHAT_MAX_SNAPSHOT_AGE_MINUTES || 30));
const dashboardUrl = String(process.env.BACKLOG_DASHBOARD_URL || "").trim();
const dataDirectory = process.env.DATA_DIR || "data";
let stopping = false;

function stop(signal) {
  stopping = true;
  console.log(`[notifications] stopping on ${signal}`);
}

async function deliverOrganization(org, { webhook, telegram, gmail }, now = new Date()) {
  const schedule = await loadDeliveryScheduleFromMariaDb(org);
  if (!schedule) return;
  const slot = scheduleSlot(schedule, now);
  if (!slot) return;
  const backlog = await loadLatestSnapshot({ org, dataDirectory });
  if (!backlog) {
    console.warn(`[notifications] ${org}: scheduled delivery is due but no backlog snapshot exists.`);
    return;
  }
  const ageMinutes = (now.getTime() - Date.parse(backlog.generatedAt)) / 60_000;
  if (ageMinutes > maximumSnapshotAgeMinutes) {
    console.warn(`[notifications] ${org}: waiting for a fresh snapshot (${Math.floor(ageMinutes)}m old).`);
    return;
  }
  const threadKey = `backlog-${org.toLowerCase().replace(/[^a-z0-9-]/g, "-")}-${slot.localDate}`.slice(0, 128);
  const deliveryKey = `google-chat:${org.toLowerCase()}:${slot.localDate}`;
  const [testHealth, recipients] = await Promise.all([
    loadLatestTestHealth({ org, dataDirectory }),
    listGoogleChatRecipients(org)
  ]);
  const claim = await claimGoogleChatDelivery({
    org, deliveryKey, snapshotGeneratedAt: backlog.generatedAt,
    scheduledFor: slot.scheduledFor, threadKey
  });
  if (!claim.claimed) return;

  let rootMessageName = null;
  let attempted = 0;
  let delivered = 0;
  let failed = 0;
  let firstError = null;

  const attempt = async ({ kind, githubLogin = null, chatUserId = null }, send) => {
    attempted += 1;
    try {
      const result = await send();
      const messageName = result?.name || (result?.message_id ? String(result.message_id) : null);
      rootMessageName ||= messageName;
      delivered += 1;
      await recordGoogleChatMessage(claim.id, { githubLogin, chatUserId, kind, status: "delivered", messageName });
    } catch (error) {
      failed += 1;
      firstError ||= error;
      await recordGoogleChatMessage(claim.id, { githubLogin, chatUserId, kind, status: "failed", error: error.message });
    }
  };

  if (webhook) {
    await attempt({ kind: "summary" }, () => postGoogleChatMessage({
      webhook,
      text: buildGoogleChatRootMessage(backlog, testHealth, { dashboardUrl, timezone: schedule.timezone }),
      threadKey
    }));
    await attempt({ kind: "leaderboard" }, () => postGoogleChatMessage({
      webhook,
      text: buildGoogleChatLeaderboardMessage(backlog),
      threadKey,
      reply: true
    }));

    const people = new Map((backlog.people || []).map((person) => [String(person.login || person.id).toLowerCase(), person]));
    for (const recipient of recipients.filter((entry) => entry.enabled && entry.chatUserId)) {
      const person = people.get(recipient.githubLogin.toLowerCase());
      if (!person?.items?.length) continue;
      await attempt({ kind: "person", githubLogin: recipient.githubLogin, chatUserId: recipient.chatUserId }, () =>
        postGoogleChatMessage({
          webhook,
          text: buildGoogleChatPersonMessage(person, recipient.chatUserId, { dashboardUrl }),
          threadKey,
          reply: true
        })
      );
    }
  }

  if (telegram) {
    const message = buildTelegramOverallMessage(backlog, testHealth, { dashboardUrl, timezone: schedule.timezone, recipients });
    await attempt({ kind: "telegram-summary" }, () =>
      sendTelegramMessage(telegram, message.text, { replyMarkup: message.replyMarkup })
    );
  }

  if (gmail) await attempt({ kind: "gmail-summary" }, () =>
    sendGmailMessage(gmail, buildGmailOverallMessage(backlog, testHealth, {
      dashboardUrl, timezone: schedule.timezone
    }))
  );

  const status = failed ? delivered ? "partial" : "failed" : "completed";
  await completeGoogleChatDelivery(claim.id, {
    status, attempted, delivered, failed, rootMessageName, error: firstError?.message || null
  });
  console.log(`[notifications] ${org}: ${status} · ${delivered}/${attempted} weekly messages delivered.`);
}

async function deliverPriorityReminder(org, { webhook, telegram, gmail }, now = new Date()) {
  const schedule = await loadDeliveryScheduleFromMariaDb(org);
  if (!schedule) return;
  const slot = duePriorityReminder({ org, schedule, referenceTime: now });
  if (!slot) return;

  const backlog = await loadLatestSnapshot({ org, dataDirectory });
  if (!backlog) return;
  const ageMinutes = (now.getTime() - Date.parse(backlog.generatedAt)) / 60_000;
  if (ageMinutes > maximumSnapshotAgeMinutes) return;

  const history = await loadPriorityReminderHistory(org, now);
  const selected = selectPriorityReminder(backlog, {
    history,
    referenceTime: now,
    seed: slot.deliveryKey
  });
  if (!selected) return;
  const claim = await claimGoogleChatDelivery({
    org,
    deliveryKey: slot.deliveryKey,
    snapshotGeneratedAt: backlog.generatedAt,
    scheduledFor: slot.scheduledFor,
    threadKey: slot.threadKey
  });
  if (!claim.claimed) return;

  let attempted = 0;
  let delivered = 0;
  let failed = 0;
  let rootMessageName = null;
  let firstError = null;
  const login = selected.person.login || selected.person.id;
  const recipients = await listGoogleChatRecipients(org);
  const recipient = recipients.find((entry) => entry.enabled
    && entry.githubLogin.toLowerCase() === String(login).toLowerCase());
  const acknowledgementUrl = await createAcknowledgementUrl(dashboardUrl, {
    org,
    actionKey: selected.actionKey,
    githubLogin: login,
    repository: selected.item.repository,
    kind: selected.item.kind,
    number: selected.item.number,
    title: selected.item.title,
    severity: selected.item.level,
    threadKey: slot.threadKey
  }, { referenceTime: now });
  const record = async (kind, chatUserId, send) => {
    attempted += 1;
    try {
      const result = await send();
      const messageName = result?.name || (result?.message_id ? String(result.message_id) : null);
      rootMessageName ||= messageName;
      delivered += 1;
      await recordGoogleChatMessage(claim.id, { githubLogin: login, chatUserId, kind, status: "delivered", messageName });
    } catch (error) {
      failed += 1;
      firstError ||= error;
      await recordGoogleChatMessage(claim.id, { githubLogin: login, chatUserId, kind, status: "failed", error: error.message });
    }
  };

  if (webhook) {
    await record("reminder", recipient?.chatUserId || null, () => postGoogleChatMessage({
      webhook,
      text: buildGoogleChatPriorityReminder(selected, {
        chatUserId: recipient?.chatUserId || "",
        dashboardUrl,
        acknowledgementUrl
      }),
      cardsV2: buildGoogleChatAcknowledgementCard(acknowledgementUrl)
    }));
  }

  if (telegram) {
    const message = buildTelegramPriorityReminder(selected, {
      dashboardUrl,
      telegramUsername: recipient?.telegramUsername || "",
      acknowledgementUrl
    });
    await record("telegram-reminder", null, () =>
      sendTelegramMessage(telegram, message.text, { replyMarkup: message.replyMarkup })
    );
  }

  if (gmail) await record("gmail-reminder", null, () => sendGmailMessage(gmail,
    buildGmailPriorityReminder(selected, { dashboardUrl, acknowledgementUrl })
  ));

  const status = failed ? delivered ? "partial" : "failed" : "completed";
  if (delivered) {
    await recordPriorityReminderEvent({
      org,
      deliveryKey: slot.deliveryKey,
      actionKey: selected.actionKey,
      githubLogin: login,
      severity: selected.item.level,
      itemScore: selected.item.score,
      sentAt: now
    });
  }
  await completeGoogleChatDelivery(claim.id, {
    status, attempted, delivered, failed, rootMessageName, error: firstError?.message || null
  });
  console.log(`[notifications] ${org}: ${status} ${selected.item.level.toUpperCase()} reminder for ${login} · ${selected.item.repository}#${selected.item.number} · priority ${selected.evaluation.priority.toFixed(2)} · ${delivered}/${attempted} channels.`);
}

async function deliverWarnDigest(org, { webhook, telegram, gmail }, now = new Date()) {
  const schedule = await loadDeliveryScheduleFromMariaDb(org);
  if (!schedule) return;
  const slot = dueWarnDigest({ org, schedule, referenceTime: now });
  if (!slot) return;
  const backlog = await loadLatestSnapshot({ org, dataDirectory });
  if (!backlog) return;
  const ageMinutes = (now.getTime() - Date.parse(backlog.generatedAt)) / 60_000;
  if (ageMinutes > maximumSnapshotAgeMinutes) return;
  const allCandidates = warnDigestItems(backlog, 500);
  const candidates = allCandidates.slice(0, 10);
  if (!candidates.length) return;
  const claim = await claimGoogleChatDelivery({
    org,
    deliveryKey: slot.deliveryKey,
    snapshotGeneratedAt: backlog.generatedAt,
    scheduledFor: slot.scheduledFor,
    threadKey: slot.threadKey
  });
  if (!claim.claimed) return;

  const recipients = await listGoogleChatRecipients(org);
  let attempted = 0;
  let delivered = 0;
  let failed = 0;
  let rootMessageName = null;
  let firstError = null;
  const send = async (kind, operation) => {
    attempted += 1;
    try {
      const result = await operation();
      const messageName = result?.name || (result?.message_id ? String(result.message_id) : null);
      rootMessageName ||= messageName;
      delivered += 1;
      await recordGoogleChatMessage(claim.id, { kind, status: "delivered", messageName });
    } catch (error) {
      failed += 1;
      firstError ||= error;
      await recordGoogleChatMessage(claim.id, { kind, status: "failed", error: error.message });
    }
  };

  if (webhook) await send("warn-digest", () => postGoogleChatMessage({
    webhook,
    text: buildGoogleChatWarnDigest(backlog, candidates, {
      recipients, dashboardUrl, totalCount: allCandidates.length
    }),
    threadKey: slot.threadKey
  }));
  if (telegram) {
    const message = buildTelegramWarnDigest(backlog, candidates, {
      recipients, dashboardUrl, totalCount: allCandidates.length
    });
    await send("telegram-warn", () => sendTelegramMessage(telegram, message.text, { replyMarkup: message.replyMarkup }));
  }
  if (gmail) await send("gmail-warn", () => sendGmailMessage(gmail,
    buildGmailWarnDigest(backlog, candidates, {
      dashboardUrl, totalCount: allCandidates.length
    })
  ));

  const status = failed ? delivered ? "partial" : "failed" : "completed";
  if (delivered) {
    await recordPriorityReminderEvent({
      org,
      deliveryKey: slot.deliveryKey,
      actionKey: `warn-digest:${slot.localDate}`,
      githubLogin: "warn-digest",
      severity: "warn",
      itemScore: 0,
      sentAt: now
    });
  }
  await completeGoogleChatDelivery(claim.id, {
    status, attempted, delivered, failed, rootMessageName, error: firstError?.message || null
  });
  console.log(`[notifications] ${org}: ${status} WARN digest · ${allCandidates.length} actions (${candidates.length} shown) · ${delivered}/${attempted} channels.`);
}

async function deliverExpiredAcknowledgementNotice(org, { webhook, telegram, gmail }, now = new Date()) {
  const schedule = await loadDeliveryScheduleFromMariaDb(org);
  if (!schedule?.priorityRemindersEnabled || !isReminderWorkWindow(schedule, now)) return;
  const history = await loadPriorityReminderHistory(org, now);
  const lastLogicalSend = Date.parse(history.latestSentAt);
  if (Number.isFinite(lastLogicalSend)
    && now.getTime() - lastLogicalSend < globalReminderIntervalMinutes * 60_000) return;

  const backlog = await loadLatestSnapshot({ org, dataDirectory });
  if (!backlog) return;
  const ageMinutes = (now.getTime() - Date.parse(backlog.generatedAt)) / 60_000;
  if (ageMinutes > maximumSnapshotAgeMinutes) return;

  for (let checked = 0; checked < 20; checked += 1) {
    const acknowledgement = await claimExpiredReminderAcknowledgement(org, { referenceTime: now });
    if (!acknowledgement) return;
    const selected = findPriorityAction(backlog, acknowledgement.actionKey);
    if (!selected) {
      await completeExpiredReminderAcknowledgement(acknowledgement.id, {
        outcome: "resolved", referenceTime: now
      });
      continue;
    }

    const login = selected.person.login || selected.person.id;
    const recipients = await listGoogleChatRecipients(org);
    const recipient = recipients.find((entry) => entry.enabled
      && entry.githubLogin.toLowerCase() === String(login).toLowerCase());
    let attempted = 0;
    let delivered = 0;
    let failed = 0;
    const send = async (operation) => {
      attempted += 1;
      try {
        await operation();
        delivered += 1;
      } catch {
        failed += 1;
      }
    };

    if (webhook) await send(() => postGoogleChatMessage({
      webhook,
      text: buildGoogleChatAcknowledgementExpired(selected, acknowledgement, {
        chatUserId: recipient?.chatUserId || "",
        timezone: schedule.timezone
      })
    }));
    if (telegram) {
      const message = buildTelegramAcknowledgementExpired(selected, acknowledgement, {
        telegramUsername: recipient?.telegramUsername || "",
        timezone: schedule.timezone
      });
      await send(() => sendTelegramMessage(telegram, message.text, { replyMarkup: message.replyMarkup }));
    }
    if (gmail) await send(() => sendGmailMessage(gmail,
      buildGmailAcknowledgementExpired(selected, acknowledgement, { timezone: schedule.timezone })
    ));

    if (!delivered) {
      await completeExpiredReminderAcknowledgement(acknowledgement.id, {
        outcome: "failed", referenceTime: now, retry: true
      });
      console.log(`[notifications] ${org}: failed acknowledgement-expiry notice for ${login} · ${selected.item.repository}#${selected.item.number} · 0/${attempted} channels.`);
      return;
    }
    await recordPriorityReminderEvent({
      org,
      deliveryKey: `acknowledgement-expired:${org}:${acknowledgement.id}:${Date.parse(acknowledgement.snoozedUntil)}`,
      actionKey: acknowledgement.actionKey,
      githubLogin: login,
      severity: selected.item.level,
      itemScore: selected.item.score,
      sentAt: now
    });
    await completeExpiredReminderAcknowledgement(acknowledgement.id, {
      outcome: failed ? "partial" : "delivered", referenceTime: now
    });
    console.log(`[notifications] ${org}: ${failed ? "partial" : "completed"} acknowledgement-expiry notice for ${login} · ${selected.item.repository}#${selected.item.number} · ${delivered}/${attempted} channels.`);
    return;
  }
}

async function loop() {
  while (!stopping) {
    try {
      const [webhook, telegram, gmail] = await Promise.all([
        readStoredGoogleChatWebhook(),
        readStoredTelegramConfig(),
        readStoredGmailConfig()
      ]);
      if (webhook || telegram || gmail) {
        const configured = process.env.GITHUB_ORG ? [process.env.GITHUB_ORG] : [];
        const organizations = [...new Set([...configured, ...await listOrganizationsFromMariaDb()])];
        for (const org of organizations) {
          await deliverOrganization(org, { webhook, telegram, gmail });
          await deliverWarnDigest(org, { webhook, telegram, gmail });
          await deliverExpiredAcknowledgementNotice(org, { webhook, telegram, gmail });
          await deliverPriorityReminder(org, { webhook, telegram, gmail });
        }
      }
    } catch (error) {
      console.error(`[notifications] worker error: ${error.message}`);
    }
    if (!stopping) await delay(pollSeconds * 1000);
  }
}

process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));

try {
  await loop();
} finally {
  await closeMariaDbPool();
}
