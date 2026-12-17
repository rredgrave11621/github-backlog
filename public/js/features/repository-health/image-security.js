import { byId, escapeHtml, safeHttpUrl, toast } from "../../core/dom.js";
import { relativeTime, relativeTimeFuture } from "../../core/dates.js";
import { sameReport } from "../../core/report-cache.js";

export const containerRiskOrder = { unknown: 0, no_tag: 0, clean: 1, low: 2, moderate: 3, high: 4, critical: 5, failed: 6 };

export function containerRiskLabel(risk) {
  return {
    critical: "CRITICAL",
    high: "HIGH",
    moderate: "MEDIUM",
    low: "LOW",
    clean: "CLEAN",
    failed: "SCAN FAILED",
    unknown: "NOT SCANNED",
    no_tag: "NO TAGGED IMAGE"
  }[risk] || String(risk || "unknown").toUpperCase();
}

export function containerRiskBadge(risk = "unknown", title = "") {
  return `<span class="repo-security ${escapeHtml(risk)}"${title ? ` title="${escapeHtml(title)}"` : ""}>${escapeHtml(containerRiskLabel(risk))}</span>`;
}

function containerDetailKey(org, image) {
  return JSON.stringify([org, image.packageName, image.scannedAt]);
}

export function createImageSecurity({ state, renderRepositories }) {
  function containerFindingDetails(report, image, priorityCount, fixableCount) {
    if (!priorityCount) return `<p class="security-no-evidence">No Critical or High vulnerabilities were detected.</p>`;
    const detail = state.containerSecurityDetail;
    if (detail?.key !== containerDetailKey(report.org, image) || detail.loading) {
      return `<p class="security-no-evidence" role="status">Loading Critical / High vulnerability details…</p>`;
    }
    if (detail.error) return `<p class="security-no-evidence" role="status">${escapeHtml(detail.error)}</p>`;
    const priorityFindings = detail.findings.filter((finding) => ["CRITICAL", "HIGH"].includes(finding.severity));
    if (!priorityFindings.length) return `<p class="security-no-evidence">Detailed Critical/High evidence will appear after this package’s next scan.</p>`;
    const findingRows = priorityFindings.map((finding) => {
      const primaryUrl = safeHttpUrl(finding.primaryUrl);
      const vulnerability = primaryUrl
        ? `<a href="${escapeHtml(primaryUrl)}" target="_blank" rel="noreferrer">${escapeHtml(finding.vulnerabilityId)}</a>`
        : escapeHtml(finding.vulnerabilityId);
      const fix = finding.fixedVersion
        ? `<code>${escapeHtml(finding.fixedVersion)}</code>`
        : `<span class="security-no-fix">No fix patch available right now</span>`;
      return `<tr><td><span class="security-severity ${escapeHtml(finding.severity.toLowerCase())}">${escapeHtml(finding.severity)}</span></td><td>${vulnerability}</td><td>${escapeHtml(finding.packageName || "unknown")}</td><td><code>${escapeHtml(finding.installedVersion || "unknown")}</code></td><td>${fix}</td></tr>`;
    }).join("");
    const noFixCount = Math.max(0, Number(image.unfixedPriorityCount ?? (priorityCount - fixableCount)));
    return `<div class="security-detail-head"><strong>Critical / High vulnerability details</strong><span>${fixableCount.toLocaleString()} fixable · ${noFixCount.toLocaleString()} without a fix patch · showing ${priorityFindings.length.toLocaleString()} of ${priorityCount.toLocaleString()}</span></div>
      <table class="security-finding-table"><thead><tr><th>Severity</th><th>Vulnerability</th><th>Component</th><th>Installed</th><th>Fix patch</th></tr></thead><tbody>${findingRows}</tbody></table>`;
  }

  async function loadContainerFindingDetails() {
    if (byId("repositoryHealthSection").hidden) return;
    const report = state.containerSecurity;
    const image = report?.images?.find((row) => row.packageName === state.containerSecurityExpandedPackage);
    if (!image?.scannedAt || !(Number(image.counts?.CRITICAL || 0) + Number(image.counts?.HIGH || 0))) return;
    const key = containerDetailKey(report.org, image);
    if (state.containerSecurityDetail?.key === key && !state.containerSecurityDetail.error) return;
    const detail = { key, loading: true, error: null, findings: [] };
    state.containerSecurityDetail = detail;
    renderContainerSecurity();
    try {
      const query = new URLSearchParams({ org: report.org, package: image.packageName, scannedAt: image.scannedAt });
      const response = await fetch(`/api/container-security/findings?${query}`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Unable to load vulnerability details.");
      detail.findings = data.findings;
    } catch (error) {
      detail.error = error.message;
    } finally {
      detail.loading = false;
      if (state.containerSecurityDetail === detail && state.containerSecurityExpandedPackage === image.packageName) renderContainerSecurity();
    }
  }

  function renderContainerSecurity() {
    renderContainerScanStatus();
    const report = state.containerSecurity;
    byId("containerSecurityEmpty").hidden = Boolean(report);
    byId("containerSecurityMetrics").hidden = !report;
    byId("containerSecurityTableWrap").hidden = !report;
    if (!report) {
      byId("containerSecurityGenerated").textContent = "Waiting for the first Trivy scan";
      byId("containerSecurityRows").innerHTML = "";
      return;
    }
    const summary = report.summary || {};
    const packageSelect = byId("containerScanPackage");
    if (packageSelect) {
      const selected = packageSelect.value;
      const packageNames = [...new Set((report.images || []).map((image) => image.packageName).filter(Boolean))]
        .sort((a, b) => a.localeCompare(b));
      packageSelect.innerHTML = `<option value="">All GHCR packages</option>${packageNames
        .map((packageName) => `<option value="${escapeHtml(packageName)}">${escapeHtml(packageName)}</option>`).join("")}`;
      if (packageNames.includes(selected)) packageSelect.value = selected;
    }
    const inventoryLabel = report.inventoryCollectedAt ? `GHCR inventory ${relativeTime(report.inventoryCollectedAt)}` : "GHCR inventory refresh pending";
    byId("containerSecurityGenerated").textContent = [inventoryLabel, report.trivyVersion && `Trivy ${report.trivyVersion} · ${report.platform || "platform unavailable"}`].filter(Boolean).join(" · ");
    byId("containerPackageLabel").textContent = report.inventoryCollectedAt ? "GHCR packages" : "Known packages";
    byId("containerPackageCount").textContent = summary.packages || 0;
    byId("containerScannedCount").textContent = summary.scanned || 0;
    byId("containerPendingCount").textContent = summary.pending || 0;
    byId("containerNoTagCount").textContent = summary.noTag || 0;
    byId("containerCriticalCount").textContent = summary.critical || 0;
    byId("containerHighCount").textContent = summary.high || 0;
    byId("containerCleanCount").textContent = summary.clean || 0;
    byId("containerFailedCount").textContent = summary.failed || 0;
    const images = (report.images || []).filter((image) => state.containerSecurityFilter === "all" || image.risk === state.containerSecurityFilter);
    byId("containerSecurityRows").innerHTML = images.map((image) => {
      const packageName = image.packageName || "unknown";
      const hasFindingsResult = !["unknown", "no_tag", "failed"].includes(image.risk);
      const tags = (image.tags || []).slice(0, 3).join(", ") || "—";
      const hiddenTags = Math.max(0, (image.tags || []).length - 3);
      const digest = String(image.digest || "—");
      const error = image.error ? String(image.error).slice(0, 500) : "";
      const criticalCount = Number(image.counts?.CRITICAL || 0);
      const highCount = Number(image.counts?.HIGH || 0);
      const fixableCount = Number(image.fixableCount || 0);
      const priorityCount = criticalCount + highCount;
      const expanded = state.containerSecurityExpandedPackage === packageName;
      const cooldownHours = Number(state.containerScan.schedule.cooldownHours || 12);
      const lastCheckedAt = image.checkedAt || image.scannedAt;
      const nextScanAt = lastCheckedAt ? new Date(Date.parse(lastCheckedAt) + cooldownHours * 60 * 60 * 1000) : null;
      const nextScanLabel = !state.containerScan.schedule.enabled ? "auto scan off"
        : !nextScanAt || nextScanAt.getTime() <= Date.now() ? "eligible now" : relativeTimeFuture(nextScanAt);
      const packageCell = image.packageUrl
        ? `<a href="${escapeHtml(image.packageUrl)}" target="_blank" rel="noreferrer">${escapeHtml(packageName)}</a>`
        : `<strong>${escapeHtml(packageName)}</strong>`;
      return `<tr>
        <td class="security-package">${packageCell}${error ? `<small title="${escapeHtml(error)}">${escapeHtml(error)}</small>` : ""}</td>
        <td>${image.repository ? escapeHtml(image.repository) : "—"}</td>
        <td class="security-tags">${escapeHtml(tags)}${hiddenTags ? ` +${hiddenTags}` : ""}</td>
        <td><code title="${escapeHtml(digest)}">${escapeHtml(digest.slice(0, 19))}${digest.length > 19 ? "…" : ""}</code></td>
        <td class="security-count critical${criticalCount ? "" : " zero"}">${hasFindingsResult ? criticalCount.toLocaleString() : "—"}</td>
        <td class="security-count high${highCount ? "" : " zero"}">${hasFindingsResult ? highCount.toLocaleString() : "—"}</td>
        <td class="security-count fixable${fixableCount ? "" : " zero"}">${hasFindingsResult ? fixableCount.toLocaleString() : "—"}</td>
        <td class="security-freshness"><strong>${lastCheckedAt ? escapeHtml(relativeTime(lastCheckedAt)) : "Not checked"}</strong><small>Next: ${escapeHtml(nextScanLabel)}</small></td>
        <td>${containerRiskBadge(image.risk, error)}</td>
        <td>${hasFindingsResult ? `<button type="button" class="security-detail-toggle" data-security-details="${escapeHtml(packageName)}" aria-expanded="${expanded}">${expanded ? "Hide" : "View"}</button>` : "—"}</td>
      </tr>${hasFindingsResult && expanded ? `<tr class="security-detail-row"><td colspan="10">${containerFindingDetails(report, image, priorityCount, fixableCount)}</td></tr>` : ""}`;
    }).join("");
  }

  function renderContainerScanStatus({ syncEditor = false } = {}) {
    const scan = state.containerScan;
    const request = scan.request;
    const status = request?.status || "idle";
    const statusLabel = byId("containerScanStatus");
    const progressLabel = byId("containerScanProgress");
    const dot = byId("containerScanDot");
    if (!statusLabel || !progressLabel || !dot) return;
    dot.className = `audit-state-dot ${status === "pending" || status === "running" ? "running" : status}`;
    if (!scan.loaded) {
      statusLabel.textContent = "Container scanner loading…";
      progressLabel.textContent = "Reading schedule and latest scan request.";
    } else if (status === "pending") {
      statusLabel.textContent = request.packageName ? `${request.packageName} scan queued` : "GHCR scan queued";
      progressLabel.textContent = request.packageName ? "Only this package will be scanned." : "The Trivy worker will begin shortly.";
    } else if (status === "running") {
      const progress = request.progress?.total === 0 || request.progress?.total
        ? ` · ${request.progress.current}/${request.progress.total} images`
        : "";
      statusLabel.textContent = `${request.packageName || "GHCR"} scan running${progress}`;
      progressLabel.textContent = `Started ${relativeTime(request.startedAt)} · results appear here after each image finishes.`;
    } else if (status === "failed") {
      statusLabel.textContent = "Latest GHCR scan failed; previous report preserved";
      progressLabel.textContent = request.error || "Check the Trivy worker log and GitHub package permissions.";
    } else if (status === "completed") {
      statusLabel.textContent = `Latest ${request.packageName || "GHCR"} scan completed ${relativeTime(request.completedAt)}`;
      progressLabel.textContent = request.packageName
        ? (request.source === "cooldown"
          ? `Automatically rescanned ${request.packageName} after its cooldown expired.`
          : `Updated only ${request.packageName}; other package results were preserved.`)
        : (request.source === "scheduled" ? "Completed by the daily schedule." : "Completed from an on-demand request.");
    } else {
      statusLabel.textContent = "Ready to scan GHCR images";
      progressLabel.textContent = "Scans the newest tagged digest in each organization container package.";
    }
    if (syncEditor) {
      byId("containerScanEnabled").checked = Boolean(scan.schedule.enabled);
      byId("containerScanCooldownHours").value = scan.schedule.cooldownHours;
    }
    applyContainerScanAccess();
  }

  function applyContainerScanAccess() {
    const locked = !state.adminSession.authenticated;
    const running = ["pending", "running"].includes(state.containerScan.request?.status);
    for (const id of ["containerScanEnabled", "containerScanCooldownHours", "containerScanPackage", "saveContainerScanSchedule"]) {
      const control = byId(id);
      if (control) control.disabled = locked;
    }
    const run = byId("runContainerScan");
    if (run) {
      run.disabled = locked || running;
      const packageName = byId("containerScanPackage")?.value;
      run.textContent = running ? "Scan in progress…" : (packageName ? "Scan selected package" : "Scan all GHCR");
      run.title = locked ? "Administrator sign-in is required to scan organization container packages." : "";
    }
  }

  async function loadLatestContainerSecurity({ silent = false, org = state.org } = {}) {
    if (!org || org === "GitHub") return null;
    try {
      const validatingCurrentOrg = String(state.containerSecurity?.org || state.data.org || "").toLowerCase() === String(org).toLowerCase();
      const headers = validatingCurrentOrg && state.reportEtags.containerSecurity
        ? { "If-None-Match": state.reportEtags.containerSecurity }
        : {};
      const response = await fetch(`/api/container-security/latest?org=${encodeURIComponent(org)}&view=summary`, { headers });
      if (response.status === 304) return state.containerSecurity;
      if (response.status === 404) {
        if (state.containerSecurity?.org?.toLowerCase() !== org.toLowerCase()) state.containerSecurity = null;
        renderContainerSecurity();
        renderRepositories();
        return null;
      }
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not read the container-security scan.");
      const changed = !sameReport(state.containerSecurity, data) || state.containerSecurity?.inventoryCollectedAt !== data.inventoryCollectedAt;
      state.reportEtags.containerSecurity = response.headers.get("etag");
      if (changed) {
        state.containerSecurity = data;
        renderContainerSecurity();
        renderRepositories();
        loadContainerFindingDetails();
      }
      return state.containerSecurity;
    } catch (error) {
      console.warn(error.message);
      if (!silent) toast("Container-security results could not be loaded.");
      return null;
    }
  }

  async function loadContainerScanStatus({ silent = true, syncEditor = false, org = state.org || state.data.org } = {}) {
    if (!org || org === "GitHub") return null;
    const previousScan = state.containerScan;
    const previous = previousScan.request;
    try {
      const response = await fetch(`/api/container-security/scan?org=${encodeURIComponent(org)}`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not read the container scan status.");
      state.containerScan = { ...data, loaded: true };
      renderContainerScanStatus({ syncEditor: syncEditor || !previous });
      const completedNow = data.request?.status === "completed"
        && (previous?.id !== data.request.id || previous?.status !== "completed");
      const progressChanged = data.request?.status === "running"
        && (previous?.id !== data.request.id || previous?.progress?.current !== data.request.progress?.current);
      const latestResultChanged = Boolean(data.latestResult?.scannedAt)
        && data.latestResult.scannedAt !== previousScan.latestResult?.scannedAt;
      const inventoryChanged = data.inventoryCollectedAt !== previousScan.inventoryCollectedAt;
      if (completedNow || progressChanged || latestResultChanged || inventoryChanged) {
        await loadLatestContainerSecurity({ silent: true, org });
      }
      return data;
    } catch (error) {
      console.warn(error.message);
      if (!silent) toast(error.message);
      return null;
    }
  }

  async function saveContainerScanSchedule(event) {
    event?.preventDefault();
    const button = byId("saveContainerScanSchedule");
    button.disabled = true;
    button.textContent = "Saving…";
    try {
      const org = state.org || state.data.org;
      const response = await fetch(`/api/container-security/scan/schedule?org=${encodeURIComponent(org)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: byId("containerScanEnabled").checked,
          cooldownHours: Number(byId("containerScanCooldownHours").value)
        })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not save the container scan schedule.");
      state.containerScan.schedule = data.schedule;
      state.containerScan.loaded = true;
      renderContainerScanStatus({ syncEditor: true });
      toast(data.schedule.enabled
        ? `Automatic GHCR rescan saved · ${data.schedule.cooldownHours}h cooldown per package.`
        : "Automatic GHCR rescan disabled.");
    } catch (error) {
      toast(error.message);
    } finally {
      button.textContent = "Save policy";
      applyContainerScanAccess();
    }
  }

  async function runContainerScanNow() {
    const button = byId("runContainerScan");
    button.disabled = true;
    button.textContent = "Queueing…";
    try {
      const org = state.org || state.data.org;
      const packageName = byId("containerScanPackage").value || null;
      const response = await fetch(`/api/container-security/scan?org=${encodeURIComponent(org)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ packageName })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not queue the GHCR scan.");
      state.containerScan.request = data.request;
      state.containerScan.loaded = true;
      renderContainerScanStatus();
      toast(data.queued
        ? (packageName ? `Trivy scan queued for ${packageName}.` : "Deterministic Trivy scan queued for all packages.")
        : "A container scan is already queued or running.");
    } catch (error) {
      toast(error.message);
    } finally {
      applyContainerScanAccess();
    }
  }

  return {
    renderContainerSecurity,
    applyContainerScanAccess,
    loadContainerFindingDetails,
    loadLatestContainerSecurity,
    loadContainerScanStatus,
    saveContainerScanSchedule,
    runContainerScanNow
  };
}
