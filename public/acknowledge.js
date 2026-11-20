const byId = (id) => document.getElementById(id);
const token = new URLSearchParams(location.search).get("token") || "";

function localTime(value) {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? "the recorded expiry" : parsed.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

function showError(message) {
  byId("ackTitle").textContent = "Link unavailable";
  byId("ackDescription").textContent = "This reminder could not be acknowledged.";
  byId("ackStatus").hidden = false;
  byId("ackStatus").classList.add("error");
  byId("ackStatus").textContent = message;
  byId("ackButton").disabled = true;
}

function showItem(data) {
  const item = data.item;
  byId("ackTitle").textContent = data.active ? "Reminder already acknowledged" : "Pause this reminder?";
  byId("ackDescription").textContent = data.active
    ? "This action is currently inside its 24-hour acknowledgement window."
    : "Confirm below to pause reminders for this exact action for 24 hours.";
  byId("ackOwner").textContent = `@${item.githubLogin}`;
  byId("ackItem").textContent = `${item.repository}#${item.number} · ${item.kind.replaceAll("_", " ")}`;
  byId("ackItemTitle").textContent = item.title || "Untitled action";
  byId("ackDetails").hidden = false;
  if (data.active) {
    byId("ackStatus").hidden = false;
    byId("ackStatus").textContent = `Paused until ${localTime(data.acknowledgement.snoozedUntil)}.`;
    byId("ackButton").disabled = true;
  } else {
    byId("ackButton").disabled = false;
  }
}

async function inspect() {
  if (!token) return showError("The acknowledgement token is missing.");
  try {
    const response = await fetch(`/api/reminders/acknowledge?token=${encodeURIComponent(token)}`, { headers: { Accept: "application/json" } });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "The acknowledgement link is invalid.");
    showItem(data);
  } catch (error) {
    showError(error.message || "Unable to validate this acknowledgement link.");
  }
}

byId("ackButton").addEventListener("click", async () => {
  byId("ackButton").disabled = true;
  byId("ackButton").textContent = "Acknowledging…";
  try {
    const response = await fetch("/api/reminders/acknowledge", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ token })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Unable to acknowledge this reminder.");
    byId("ackTitle").textContent = "Acknowledged";
    byId("ackDescription").textContent = "This action's reminder is paused for 24 hours.";
    byId("ackStatus").hidden = false;
    byId("ackStatus").classList.remove("error");
    const delivered = Number(data.notification?.delivered || 0);
    const confirmation = delivered ? ` Confirmation posted to ${delivered} notification channel${delivered === 1 ? "" : "s"}.` : "";
    byId("ackStatus").textContent = `Reminders resume after ${localTime(data.acknowledgement.snoozedUntil)} if the action is still unresolved.${confirmation}`;
    byId("ackButton").textContent = "Acknowledged for 24h";
  } catch (error) {
    byId("ackButton").textContent = "Try again";
    byId("ackButton").disabled = false;
    showError(error.message || "Unable to acknowledge this reminder.");
  }
});

inspect();
