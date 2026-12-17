import { byId, escapeHtml, toast } from "../../core/dom.js";
import { relativeTime } from "../../core/dates.js";
import { sameReport } from "../../core/report-cache.js";
import { populateTimezoneOptions } from "../../core/timezone-select.js";

function evidenceList(values, emptyLabel, limit = 3) {
  if (!values.length) return `<span class="evidence-empty">${escapeHtml(emptyLabel)}</span>`;
  const visible = values.slice(0, limit);
  const overflow = values.length - visible.length;
  return `${visible.map((value) => `<code>${escapeHtml(value)}</code>`).join("<br>")}${overflow ? `<small>+${overflow} more</small>` : ""}`;
}

function testSuiteLabel(repo) {
  const suites = repo.tests.suites || {};
  const labels = [
    ["unit-style", "unit-style"],
    ["integration", "integration"],
    ["end-to-end", "e2e"],
    ["other", "other"]
  ].filter(([key]) => suites[key] > 0).map(([key, label]) => `${label} ${suites[key]}`);
  return labels.join(" · ") || "No matched test files";
}

export function classificationLabel(value) {
  return {
    "runs-in-CI": "RUNS IN CI",
    "present-but-not-running": "TESTS NOT INTEGRATED",
    "no-tests": "NO TESTS"
  }[value] || value;
}

export function createTestHealth({ state, persistReportCache, renderRepositories }) {
  function renderTestHealth() {
    renderTestHealthAuditStatus();
    const report = state.testHealth;
    byId("ciInventoryEmpty").hidden = Boolean(report);
    byId("ciInventoryMetrics").hidden = !report;
    byId("ciInventoryTableWrap").hidden = !report;
    if (!report) {
      byId("ciInventoryGenerated").textContent = "Waiting for the first test-health audit";
      byId("ciInventoryRows").innerHTML = "";
      return;
    }
    const summary = report.summary;
    byId("ciInventoryGenerated").textContent = `Collected ${relativeTime(report.generatedAt)} · files + CI commands + runner steps`;
    byId("testRepoCount").textContent = summary.repositories;
    byId("ciRunsInCiCount").textContent = summary.runsInCi;
    byId("ciTestsNotRunningCount").textContent = summary.presentButNotRunning;
    byId("ciNoTestsCount").textContent = summary.noTests;
    const coverage = summary.repositories ? Math.round((summary.runsInCi / summary.repositories) * 100) : 0;
    byId("ciCoveragePercent").textContent = `${coverage}%`;
    const repositories = report.repositories.filter((repo) => {
      if (state.testHealthFilter === "all") return true;
      return repo.classification === state.testHealthFilter;
    });
    byId("ciInventoryRows").innerHTML = repositories.map((repo) => {
      const configPaths = (repo.ci.configs || []).map((config) => config.path);
      const commandLines = (repo.ci.commandEvidence || []).map((entry) => `${entry.path}:${entry.line} · ${entry.text}`);
      const executions = (repo.ci.executionEvidence || []).map((entry) => `${entry.job} › ${entry.step} · ${entry.stepConclusion}`);
      const testPaths = repo.tests.files || [];
      const wiring = commandLines.length
        ? evidenceList(commandLines, "No test command detected", 2)
        : evidenceList(configPaths, repo.ci.configured ? "CI exists; no test command detected" : "No recognized CI configuration", 2);
      const reasons = (repo.reasons || []).join(" ") || (repo.classification === "runs-in-CI" ? "A non-skipped test step was observed in the latest default-branch run." : "Deterministic classification complete.");
      return `<tr>
        <td><a href="${escapeHtml(repo.url || `https://github.com/${repo.repository}`)}" target="_blank" rel="noreferrer">${escapeHtml(repo.repository)}</a></td>
        <td><span class="health-state ${escapeHtml(repo.classification)}">${escapeHtml(classificationLabel(repo.classification))}</span></td>
        <td class="health-evidence"><strong>${repo.tests.fileCount} files</strong><small>${escapeHtml(testSuiteLabel(repo))}</small>${evidenceList(testPaths, "No test files matched", 2)}</td>
        <td class="health-evidence"><strong>${repo.ci.testCommandDetected ? "Inline test command" : repo.ci.executedInCi ? "Runner test step" : repo.ci.configured ? "Workflow, no test command" : "No CI config"}</strong>${wiring}</td>
        <td class="health-evidence"><strong>${repo.ci.executedInCi ? "Executed" : "Not observed"}</strong>${evidenceList(executions, "No matching non-skipped runner step", 2)}</td>
        <td class="health-reason">${escapeHtml(reasons)}</td>
      </tr>`;
    }).join("");
  }

  function renderTestHealthAuditStatus({ syncEditor = false } = {}) {
    const audit = state.testHealthAudit;
    const request = audit.request;
    const status = request?.status || "idle";
    const statusLabel = byId("testHealthAuditStatus");
    const progressLabel = byId("testHealthAuditProgress");
    const dot = byId("testHealthAuditDot");
    if (!statusLabel || !progressLabel || !dot) return;
    dot.className = `audit-state-dot ${status === "pending" || status === "running" ? "running" : status}`;
    if (!audit.loaded) {
      statusLabel.textContent = "Audit scheduler loading…";
      progressLabel.textContent = "Reading schedule and the latest audit request.";
    } else if (status === "pending") {
      statusLabel.textContent = "Audit queued";
      progressLabel.textContent = "A worker will begin the strict repository scan shortly.";
    } else if (status === "running") {
      const progress = request.progress?.total
        ? ` · ${request.progress.current}/${request.progress.total} repositories`
        : "";
      statusLabel.textContent = `Audit running${progress}`;
      progressLabel.textContent = `Started ${relativeTime(request.startedAt)} · the last valid report stays visible.`;
    } else if (status === "failed") {
      statusLabel.textContent = "Latest audit failed; previous report preserved";
      progressLabel.textContent = request.error || "Review the worker log and retry.";
    } else if (status === "completed") {
      statusLabel.textContent = `Latest audit completed ${relativeTime(request.completedAt)}`;
      progressLabel.textContent = request.source === "scheduled" ? "Completed by the daily schedule." : "Completed from a manual request.";
    } else {
      statusLabel.textContent = "Ready for a strict test-health audit";
      progressLabel.textContent = "Checks test files, workflow wiring, and observed runner steps.";
    }
    if (syncEditor) {
      byId("testHealthAuditEnabled").checked = Boolean(audit.schedule.enabled);
      byId("testHealthAuditTime").value = audit.schedule.time;
      populateTimezoneOptions(audit.schedule.timezone, "testHealthAuditTimezone");
    }
    applyTestHealthAuditAccess();
  }

  function applyTestHealthAuditAccess() {
    const locked = !state.adminSession.authenticated;
    const running = ["pending", "running"].includes(state.testHealthAudit.request?.status);
    for (const id of ["testHealthAuditEnabled", "testHealthAuditTime", "testHealthAuditTimezone", "saveTestHealthAuditSchedule"]) {
      const control = byId(id);
      if (control) control.disabled = locked;
    }
    const run = byId("runTestHealthAudit");
    if (run) {
      run.disabled = locked || running;
      run.textContent = running ? "Audit in progress…" : "Run audit now";
      run.title = locked ? "Administrator sign-in is required to run an organization-wide audit." : "";
    }
  }

  async function loadLatestTestHealth({ silent = false, org = state.org } = {}) {
    try {
      const query = org ? `?org=${encodeURIComponent(org)}` : "";
      const validatingCurrentOrg = !org || String(state.testHealth?.org || state.data.org || "").toLowerCase() === String(org).toLowerCase();
      const headers = validatingCurrentOrg && state.reportEtags.testHealth
        ? { "If-None-Match": state.reportEtags.testHealth }
        : {};
      const response = await fetch(`/api/test-health/latest${query}`, { headers });
      if (response.status === 304) return state.testHealth;
      if (response.status === 404) return void renderTestHealth();
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not read the test-health audit.");
      const changed = !sameReport(state.testHealth, data);
      if (changed) {
        state.testHealth = data;
        renderTestHealth();
        renderRepositories();
      }
      state.reportEtags.testHealth = response.headers.get("etag");
      persistReportCache();
      return state.testHealth;
    } catch (error) {
      console.warn(error.message);
      if (!silent) toast("Test-health audit could not be loaded.");
    }
  }

  async function loadTestHealthAuditStatus({ silent = true, syncEditor = false, org = state.org || state.data.org } = {}) {
    if (!org || org === "GitHub") return;
    const previous = state.testHealthAudit.request;
    try {
      const response = await fetch(`/api/test-health/audit?org=${encodeURIComponent(org)}`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not read the test-health audit status.");
      state.testHealthAudit = { ...data, loaded: true };
      renderTestHealthAuditStatus({ syncEditor: syncEditor || !previous });
      const completedNow = data.request?.status === "completed"
        && (previous?.id !== data.request.id || previous?.status !== "completed");
      if (completedNow) await loadLatestTestHealth({ silent: true, org });
      return data;
    } catch (error) {
      console.warn(error.message);
      if (!silent) toast(error.message);
    }
  }

  async function saveTestHealthAuditSchedule(event) {
    event?.preventDefault();
    const button = byId("saveTestHealthAuditSchedule");
    button.disabled = true;
    button.textContent = "Saving…";
    try {
      const org = state.org || state.data.org;
      const response = await fetch(`/api/test-health/audit/schedule?org=${encodeURIComponent(org)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: byId("testHealthAuditEnabled").checked,
          time: byId("testHealthAuditTime").value,
          timezone: byId("testHealthAuditTimezone").value
        })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not save the audit schedule.");
      state.testHealthAudit.schedule = data.schedule;
      renderTestHealthAuditStatus({ syncEditor: true });
      toast(data.schedule.enabled
        ? `Daily audit saved · ${data.schedule.time} · ${data.schedule.timezone}`
        : "Daily test-health audit disabled.");
    } catch (error) {
      toast(error.message);
    } finally {
      button.textContent = "Save schedule";
      applyTestHealthAuditAccess();
    }
  }

  async function runTestHealthAuditNow() {
    const button = byId("runTestHealthAudit");
    button.disabled = true;
    button.textContent = "Queueing…";
    try {
      const org = state.org || state.data.org;
      const response = await fetch(`/api/test-health/audit?org=${encodeURIComponent(org)}`, { method: "POST" });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not queue the test-health audit.");
      state.testHealthAudit.request = data.request;
      state.testHealthAudit.loaded = true;
      renderTestHealthAuditStatus();
      toast(data.queued ? "Strict test-health audit queued." : "An audit is already queued or running.");
    } catch (error) {
      toast(error.message);
    } finally {
      applyTestHealthAuditAccess();
    }
  }

  return {
    renderTestHealth,
    applyTestHealthAuditAccess,
    loadLatestTestHealth,
    loadTestHealthAuditStatus,
    saveTestHealthAuditSchedule,
    runTestHealthAuditNow
  };
}
