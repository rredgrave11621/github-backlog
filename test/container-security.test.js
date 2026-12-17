import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  joinContainerInventory,
  riskFromCounts,
  mergeContainerImageResults,
  selectNewestTaggedVersion,
  summarizeContainerImages, summarizeGhcrPackages,
  summarizeTrivyReport
} from "../lib/container-security.js";
import { normalizeContainerPackageName, selectDueContainerImage, validateContainerScanSchedule } from "../lib/container-security-store.js";

test("container risk is derived deterministically from the highest vulnerability severity", () => {
  assert.equal(riskFromCounts({ CRITICAL: 1, HIGH: 50 }), "critical");
  assert.equal(riskFromCounts({ HIGH: 1 }), "high");
  assert.equal(riskFromCounts({ MEDIUM: 1 }), "moderate");
  assert.equal(riskFromCounts({ LOW: 1 }), "low");
  assert.equal(riskFromCounts({ UNKNOWN: 1 }), "low");
  assert.equal(riskFromCounts({}), "clean");
});

test("Trivy results are deduplicated and fixable findings are counted", () => {
  const vulnerability = {
    VulnerabilityID: "CVE-2026-1234",
    PkgName: "openssl",
    InstalledVersion: "1.0",
    FixedVersion: "1.1",
    Severity: "CRITICAL",
    PrimaryURL: "https://example.test/CVE-2026-1234"
  };
  const summary = summarizeTrivyReport({ Results: [
    { Target: "debian", Vulnerabilities: [vulnerability, vulnerability] },
    { Target: "application", Vulnerabilities: [
      { ...vulnerability, VulnerabilityID: "CVE-2026-9999", Severity: "HIGH", FixedVersion: "" },
      { ...vulnerability, VulnerabilityID: "CVE-2026-7777", Severity: "MEDIUM", FixedVersion: "2.0" }
    ] }
  ] });
  assert.equal(summary.risk, "critical");
  assert.deepEqual(summary.counts, { CRITICAL: 1, HIGH: 1, MEDIUM: 1, LOW: 0, UNKNOWN: 0 });
  assert.equal(summary.findingCount, 3);
  assert.equal(summary.fixableCount, 1);
  assert.equal(summary.priorityFindingCount, 2);
  assert.equal(summary.unfixedPriorityCount, 1);
  assert.deepEqual(summary.priorityFindings.map((finding) => finding.severity), ["CRITICAL", "HIGH"]);
});

test("newest tagged immutable digest is selected while untagged versions are ignored", () => {
  const packageInfo = { name: "api", html_url: "https://github.com/orgs/example/packages/container/package/api", repository: { full_name: "example/api" } };
  const digestA = `sha256:${"a".repeat(64)}`;
  const digestB = `sha256:${"b".repeat(64)}`;
  const selected = selectNewestTaggedVersion(packageInfo, [
    { name: digestA, updated_at: "2026-01-01T00:00:00Z", metadata: { container: { tags: ["old"] } } },
    { name: digestB, updated_at: "2026-02-01T00:00:00Z", metadata: { container: { tags: ["latest", "v2"] } } },
    { name: `sha256:${"c".repeat(64)}`, updated_at: "2026-03-01T00:00:00Z", metadata: { container: { tags: [] } } }
  ]);
  assert.equal(selected.digest, digestB);
  assert.deepEqual(selected.tags, ["latest", "v2"]);
  assert.equal(selected.repository, "example/api");
});

test("scan summary never counts failed images as clean scans", () => {
  assert.deepEqual(summarizeContainerImages([
    { risk: "clean", findingCount: 0, fixableCount: 0 },
    { risk: "failed", findingCount: 0, fixableCount: 0 },
    { risk: "high", findingCount: 4, fixableCount: 2 },
    { risk: "unknown" }, { risk: "no_tag" }
  ]), {
    packages: 5, scanned: 2, failed: 1, pending: 1, noTag: 1, critical: 0, high: 1,
    moderate: 0, low: 0, clean: 1, findings: 4, fixable: 2
  });
});

test("the GHCR inventory includes new packages and excludes removed packages without deleting scan results", () => {
  const packages = summarizeGhcrPackages(Array.from({ length: 131 }, (_, i) => ({ name: `package-${i}` })));
  const previous = [
    { packageName: "PACKAGE-0", risk: "critical", scannedAt: "2026-12-14T00:00:00Z" },
    { packageName: "package-1", risk: "no_tag", checkedAt: "2026-12-14T00:00:00Z" },
    { packageName: "package-2", risk: "failed", scannedAt: "2026-12-14T00:00:00Z" },
    { packageName: "removed", risk: "high", scannedAt: "2026-12-14T00:00:00Z" }
  ];
  const images = joinContainerInventory(packages, previous);
  assert.equal(images.length, 131);
  assert.equal(images.find((image) => image.packageName === "package-0").risk, "critical");
  assert.equal(images.some((image) => image.packageName === "removed"), false);
  assert.equal(previous.length, 4);
  assert.deepEqual(joinContainerInventory([], previous), []);
  assert.equal(summarizeContainerImages(images).pending, 128);
  const due = selectDueContainerImage(images, 12, new Map(), new Date("2026-12-14T01:00:00Z"));
  assert.equal(due.risk, "unknown");
  assert.equal(due.lastAttemptAt, null);
});

test("a newer no-tag check takes precedence over older findings and respects cooldown", () => {
  const previous = { packageName: "api", risk: "clean", scannedAt: "2026-12-13T00:00:00Z" };
  const unchecked = { packageName: "api", risk: "no_tag", checkedAt: "2026-12-14T00:00:00Z" };
  const images = mergeContainerImageResults([previous], [unchecked]);
  assert.deepEqual(images, [unchecked]);
  assert.equal(selectDueContainerImage(images, 12, new Map(), new Date("2026-12-14T01:00:00Z")), null);
  assert.equal(selectDueContainerImage(images, 12, new Map(), new Date("2026-12-14T12:00:00Z")).packageName, "api");
});

test("incremental image results replace only the matching package", () => {
  const images = mergeContainerImageResults([
    { packageName: "api", scannedAt: "2026-01-01T00:00:00Z", risk: "high" },
    { packageName: "web", scannedAt: "2026-01-01T00:00:00Z", risk: "clean" }
  ], [
    { packageName: "API", scannedAt: "2026-02-01T00:00:00Z", risk: "clean" }
  ]);
  assert.equal(images.length, 2);
  assert.equal(images.find((image) => image.packageName.toLowerCase() === "api").risk, "clean");
  assert.equal(images.find((image) => image.packageName === "web").risk, "clean");
});

test("single-package scan target validation accepts GHCR paths and rejects unsafe input", () => {
  assert.equal(normalizeContainerPackageName(" svtechnmaa/api_v2 "), "svtechnmaa/api_v2");
  assert.equal(normalizeContainerPackageName(""), null);
  assert.throws(() => normalizeContainerPackageName("api package"), /valid GHCR package name/);
});

test("container scan cooldown is configurable and selects only the oldest expired package", () => {
  const schedule = validateContainerScanSchedule({ enabled: true, cooldownHours: 12 });
  assert.deepEqual({ enabled: schedule.enabled, cooldownHours: schedule.cooldownHours }, { enabled: true, cooldownHours: 12 });
  const reference = new Date("2026-11-23T12:00:00Z");
  const attempts = new Map([["oldest", "2026-11-23T03:00:00Z"]]);
  const due = selectDueContainerImage([
    { packageName: "fresh", scannedAt: "2026-11-23T08:00:00Z" },
    { packageName: "oldest", scannedAt: "2026-11-20T00:00:00Z" },
    { packageName: "due", scannedAt: "2026-11-22T12:00:00Z" }
  ], schedule.cooldownHours, attempts, reference);
  assert.equal(due.packageName, "due");
  assert.equal(selectDueContainerImage([{ packageName: "fresh", scannedAt: "2026-11-23T08:00:00Z" }], 12, new Map(), reference), null);
  assert.throws(() => validateContainerScanSchedule({ enabled: true, cooldownHours: 0 }), /1 to 168 hours/);
});

test("dashboard synchronizes each newly persisted image result", async () => {
  const [appSource, imageSecuritySource, storeSource] = await Promise.all([
    readFile(new URL("../public/js/app.js", import.meta.url), "utf8"),
    readFile(new URL("../public/js/features/repository-health/image-security.js", import.meta.url), "utf8"),
    readFile(new URL("../lib/container-security-store.js", import.meta.url), "utf8")
  ]);
  assert.match(storeSource, /latestResult/);
  assert.match(storeSource, /container_image_current/);
  assert.match(imageSecuritySource, /latestResultChanged/);
  assert.match(imageSecuritySource, /inventoryChanged/);
  assert.match(appSource, /visibilitychange/);
  assert.match(imageSecuritySource, /loadLatestContainerSecurity\(\{ silent: true, org \}\)/);
});

test("the dashboard requests the compact report and loads findings only for an opened package", async () => {
  const [imageSecuritySource, serverSource] = await Promise.all([
    readFile(new URL("../public/js/features/repository-health/image-security.js", import.meta.url), "utf8"),
    readFile(new URL("../server.js", import.meta.url), "utf8")
  ]);
  assert.match(imageSecuritySource, /\/api\/container-security\/latest\?org=.*&view=summary/);
  assert.match(imageSecuritySource, /URLSearchParams\(\{ org: report.org, package: image.packageName, scannedAt: image.scannedAt \}\)/);
  assert.match(imageSecuritySource, /\/api\/container-security\/findings\?\$\{query\}/);
  assert.match(serverSource, /searchParams.get\("view"\) === "summary"/);
  assert.match(serverSource, /loadContainerPackageFindings\(org, packageName, scannedAt\)/);
});
