const welcomeKey = "backlog-atlas-catlas-welcome-v1";

export function mountCatlas(getContext) {
  const get = (id) => document.getElementById(id);
  const dialog = get("catlasDialog");
  const input = get("catlasQuestion");
  const messages = get("catlasMessages");
  const status = get("catlasStatus");
  const prompts = get("catlasPrompts");
  const form = get("catlasForm");
  const launcher = get("openCatlas");
  const welcome = get("catlasWelcome");
  const chooseOrganization = get("catlasChooseOrg");
  let activeRequest = null;
  let org = "";

  // The welcome is only an introduction: no autofocus and no automatic chat requests.
  try {
    if (!localStorage.getItem(welcomeKey)) {
      welcome.hidden = false;
      localStorage.setItem(welcomeKey, "seen");
    }
  } catch { /* The launcher still works if storage is unavailable. */ }
  get("dismissCatlasWelcome").addEventListener("click", () => {
    welcome.hidden = true;
    launcher.focus({ preventScroll: true });
  });

  function appendMessage(from, text, answer) {
    const row = document.createElement("li");
    row.dataset.from = from;
    const label = document.createElement("strong");
    label.textContent = from === "catlas" ? "Catlas" : "You";
    const body = document.createElement("p");
    body.textContent = text;
    row.append(label, body);
    for (const item of answer?.items || []) {
      const entry = document.createElement("div");
      const title = document.createElement(item.url ? "a" : "b");
      title.textContent = item.title;
      if (item.url) {
        title.href = item.url;
        title.target = "_blank";
        title.rel = "noopener noreferrer";
      }
      const details = document.createElement("small");
      details.textContent = item.details;
      entry.className = "catlas-item";
      entry.append(title, details);
      row.append(entry);
    }
    if (answer?.generatedAt) {
      const format = new Intl.DateTimeFormat("en-GB", {
        dateStyle: "medium", timeStyle: "short", timeZone: answer.timeZone
      });
      const source = document.createElement("small");
      source.className = "catlas-source";
      source.textContent = `Snapshot: ${format.format(new Date(answer.generatedAt))}${answer.comparedAt ? ` · Compared with ${format.format(new Date(answer.comparedAt))}` : ""} (${answer.timeZone})`;
      row.append(source);
    }
    while (messages.childElementCount >= 10) messages.firstElementChild.remove();
    messages.append(row);
    messages.scrollTop = messages.scrollHeight;
  }

  function setBusy(busy) {
    get("catlasSend").disabled = busy;
    for (const button of prompts.querySelectorAll("button")) button.disabled = busy;
    status.textContent = busy ? "Pawing through the latest snapshot…" : "";
  }

  async function ask(question) {
    const text = question.trim();
    if (!text || !org || activeRequest) return;
    const controller = new AbortController();
    activeRequest = controller;
    appendMessage("user", text);
    input.value = "";
    setBusy(true);
    try {
      const response = await fetch("/api/catlas", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ org, question: text }), signal: controller.signal
      });
      const answer = await response.json();
      if (activeRequest !== controller || !dialog.open) return;
      appendMessage("catlas", response.ok ? answer.text : answer.error || "Catlas couldn’t answer that question.", response.ok ? answer : null);
    } catch (error) {
      if (error.name !== "AbortError" && activeRequest === controller && dialog.open) {
        appendMessage("catlas", "I couldn’t reach the backlog service. Please try again.");
      }
    } finally {
      if (activeRequest === controller) {
        activeRequest = null;
        setBusy(false);
      }
    }
  }

  launcher.addEventListener("click", () => {
    welcome.hidden = true;
    const { home, organization } = getContext();
    org = home ? "" : organization;
    get("catlasScope").textContent = org ? `Organization: ${org}` : "No organization loaded";
    form.hidden = prompts.hidden = !org;
    chooseOrganization.hidden = Boolean(org);
    messages.replaceChildren();
    input.value = "";
    appendMessage("catlas", org
      ? "I’ve got the map. Ask about backlog changes, priority actions, or the seven-day outlook."
      : home ? "Pick a saved organization and I’ll show you around its backlog."
        : "I don’t have a loaded backlog yet. Wait for it to load or choose a saved organization.");
    dialog.showModal();
    if (!form.hidden) input.focus();
  });
  chooseOrganization.addEventListener("click", (event) => {
    if (!getContext().home) return;
    event.preventDefault();
    dialog.close();
    const firstOrganization = get("homeOrganizations").querySelector("li > a");
    (firstOrganization || get("homeOrganizationsHeading")).focus();
  });
  get("closeCatlas").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    activeRequest?.abort();
    activeRequest = null;
    setBusy(false);
    messages.replaceChildren();
    input.value = "";
  });
  window.addEventListener("popstate", () => { if (dialog.open) dialog.close(); });
  prompts.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (button) ask(button.textContent);
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    ask(input.value);
  });
}
