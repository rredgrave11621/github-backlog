import { ghJson, mapLimit, pagedGet } from "./gh-client.js";

const severityRank = { CRITICAL: 5, HIGH: 4, MEDIUM: 3, LOW: 2, UNKNOWN: 1 };

export function riskFromCounts(counts = {}) {
  if (Number(counts.CRITICAL || 0) > 0) return "critical";
  if (Number(counts.HIGH || 0) > 0) return "high";
  if (Number(counts.MEDIUM || 0) > 0) return "moderate";
  if (Number(counts.LOW || 0) > 0 || Number(counts.UNKNOWN || 0) > 0) return "low";
  return "clean";
}

export function summarizeTrivyReport(report) {
  const counts = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
  const seen = new Set();
  const findings = [];
  for (const result of report?.Results || []) {
    for (const vulnerability of result.Vulnerabilities || []) {
      const severity = severityRank[vulnerability.Severity] ? vulnerability.Severity : "UNKNOWN";
      const key = [result.Target, vulnerability.VulnerabilityID, vulnerability.PkgName, vulnerability.InstalledVersion].join("|");
      if (seen.has(key)) continue;
      seen.add(key);
      counts[severity] += 1;
      findings.push({
        vulnerabilityId: vulnerability.VulnerabilityID || "UNKNOWN",
        target: result.Target || "image",
        packageName: vulnerability.PkgName || "unknown",
        installedVersion: vulnerability.InstalledVersion || null,
        fixedVersion: vulnerability.FixedVersion || null,
        severity,
        status: vulnerability.Status || null,
        title: vulnerability.Title || null,
        primaryUrl: vulnerability.PrimaryURL || null
      });
    }
  }
  findings.sort((a, b) => (severityRank[b.severity] || 0) - (severityRank[a.severity] || 0)
    || a.vulnerabilityId.localeCompare(b.vulnerabilityId) || a.packageName.localeCompare(b.packageName));
  const priorityFindings = findings.filter((finding) => ["CRITICAL", "HIGH"].includes(finding.severity));
  return {
    risk: riskFromCounts(counts),
    counts,
    findingCount: findings.length,
    fixableCount: priorityFindings.filter((finding) => finding.fixedVersion).length,
    priorityFindingCount: priorityFindings.length,
    unfixedPriorityCount: priorityFindings.filter((finding) => !finding.fixedVersion).length,
    priorityFindings,
    findings
  };
}

export function selectNewestTaggedVersion(packageInfo, versions) {
  const tagged = versions.filter((version) => Array.isArray(version.metadata?.container?.tags)
    && version.metadata.container.tags.length > 0 && /^sha256:[a-f0-9]{64}$/i.test(version.name || ""));
  tagged.sort((a, b) => Date.parse(b.updated_at || b.created_at || 0) - Date.parse(a.updated_at || a.created_at || 0));
  const version = tagged[0];
  if (!version) return null;
  const repository = packageInfo.repository?.full_name || null;
  return {
    packageName: packageInfo.name,
    packageUrl: packageInfo.html_url || null,
    repository,
    digest: version.name,
    tags: [...new Set(version.metadata.container.tags)].sort(),
    createdAt: version.created_at || null,
    updatedAt: version.updated_at || null
  };
}

function packageMetadata(entry) {
  return { packageName: entry.name, packageUrl: entry.html_url || null, repository: entry.repository?.full_name || null };
}

export async function listGhcrPackages(org) {
  return pagedGet(`orgs/${org}/packages`, { package_type: "container" }, Infinity, { org });
}

export function summarizeGhcrPackages(packages) {
  return [...new Map(packages.map((entry) => [entry.name.toLowerCase(), packageMetadata(entry)])).values()];
}

export async function discoverGhcrTargets(org, { concurrency = 4, onProgress = null, packageName = null, inventory = null } = {}) {
  const allPackages = inventory || await listGhcrPackages(org);
  const wanted = packageName ? String(packageName).trim().toLowerCase() : null;
  const packages = wanted
    ? allPackages.filter((packageInfo) => String(packageInfo.name).toLowerCase() === wanted)
    : allPackages;
  if (wanted && packages.length === 0) {
    throw new Error(`GHCR package ${packageName} was not found in ${org}.`);
  }
  let completed = 0;
  const discovered = await mapLimit(packages, Math.max(1, Math.min(8, Number(concurrency) || 4)), async (packageInfo) => {
    const name = encodeURIComponent(packageInfo.name);
    let target = null;
    for (let page = 1; ; page += 1) {
      const versions = await ghJson([
        "api", "-X", "GET", `orgs/${org}/packages/container/${name}/versions`,
        "-f", "state=active", "-f", "per_page=100", "-f", `page=${page}`
      ], { org });
      if (!Array.isArray(versions)) throw new Error(`Expected an array of versions for GHCR package ${packageInfo.name}.`);
      // GitHub returns package versions newest-first. The first page containing a tag therefore
      // contains the newest tagged immutable digest; older pages cannot improve the selection.
      target = selectNewestTaggedVersion(packageInfo, versions);
      if (target || versions.length < 100) break;
    }
    completed += 1;
    await onProgress?.({ completed, total: packages.length, packageName: packageInfo.name });
    return { ...packageMetadata(packageInfo), target };
  });
  const targets = discovered.map((entry) => entry.target).filter(Boolean);
  const untagged = discovered.filter((entry) => !entry.target).map(({ target, ...entry }) => entry);
  targets.sort((a, b) => a.packageName.localeCompare(b.packageName));
  return { packages: packages.length, targets, untagged };
}

export function summarizeContainerImages(images, packageCount = images.length) {
  const count = (risk) => images.filter((image) => image.risk === risk).length;
  return {
    packages: packageCount,
    scanned: images.filter((image) => ["critical", "high", "moderate", "low", "clean"].includes(image.risk)).length,
    failed: count("failed"),
    pending: count("unknown"),
    noTag: count("no_tag"),
    critical: count("critical"),
    high: count("high"),
    moderate: count("moderate"),
    low: count("low"),
    clean: count("clean"),
    findings: images.reduce((sum, image) => sum + Number(image.findingCount || 0), 0),
    fixable: images.reduce((sum, image) => sum + Number(image.fixableCount || 0), 0)
  };
}

export function mergeContainerImageResults(baselineImages = [], currentImages = []) {
  const merged = new Map();
  for (const image of [...baselineImages, ...currentImages]) {
    if (!image?.packageName) continue;
    const key = String(image.packageName).toLowerCase();
    const existing = merged.get(key);
    const imageTime = Date.parse(image.checkedAt || image.scannedAt || "") || 0;
    const existingTime = Date.parse(existing?.checkedAt || existing?.scannedAt || "") || 0;
    if (!existing || imageTime >= existingTime) merged.set(key, image);
  }
  return [...merged.values()].sort((a, b) => String(a.packageName).localeCompare(String(b.packageName)));
}

export function joinContainerInventory(packages, images) {
  if (!packages) return images;
  const byName = new Map(images.map((image) => [image.packageName.toLowerCase(), image]));
  return packages.map((entry) => {
    const result = byName.get(entry.packageName.toLowerCase());
    return { risk: "unknown", ...result, ...entry, repository: entry.repository || result?.repository || null };
  }).sort((a, b) => a.packageName.localeCompare(b.packageName));
}
