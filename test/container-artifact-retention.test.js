import test from "node:test";
import assert from "node:assert/strict";
import { planContainerArtifactRetention } from "../lib/container-artifact-retention.js";

const root = "/app/data/container-security";
const now = Date.parse("2026-12-14T12:00:00Z");

function scan(day, { pkg = "api", full = false, failed = false, known = true } = {}) {
  const date = `2026-12-${day}`;
  const directory = `${root}/example/${date}T100000Z`;
  return {
    run_id: Number(day), org: "example", started_at: `${date}T10:00:00Z`, platform: "linux/amd64",
    request_known: known, requested_package: full ? null : pkg, package_name: pkg,
    scanned_at: `${date}T10:00:00Z`, artifact_path: failed ? null : `${directory}/${pkg}-0123456789abcdef-linux-amd64.trivy.json`,
    manifest: `${directory}/report.json`
  };
}

test("retention deletes only older superseded files and keeps full baseline, latest raw and failed status", async () => {
  const runs = [
    scan("14", { pkg: "worker" }), scan("12", { failed: true }), scan("11"),
    scan("10", { full: true }), scan("09"), scan("08", { known: false }), scan("07", { full: true })
  ];
  const paths = new Map(runs.flatMap((run) => [run.artifact_path, run.manifest].filter(Boolean).map((path) => [path, {
    size: 20, mtimeMs: path.includes("12-14") ? now - 1000 : now - 172_800_000
  }])));
  const plan = await planContainerArtifactRetention(root, { runs, currentPaths: [runs[0].artifact_path] }, { now, inspect: async (path) => paths.get(path) });
  assert.deepEqual(plan.candidates.map((entry) => entry.path).sort(), [runs[4].artifact_path, runs[4].manifest, runs[6].artifact_path, runs[6].manifest].sort());
  assert.equal(plan.bytes, 80);
});

test("missing recent artifacts cannot displace the last usable raw file; paths outside the run are not deleted", async () => {
  const newer = scan("11");
  const lastUsable = scan("10");
  const old = scan("09");
  old.artifact_path = "/app/data/backlog.json";
  const veryOld = scan("08");
  const map = new Map([lastUsable.artifact_path, lastUsable.manifest, old.manifest, veryOld.artifact_path, veryOld.manifest, old.artifact_path]
    .map((path) => [path, { size: 10, mtimeMs: now - 200_000_000 }]));
  const plan = await planContainerArtifactRetention(root, { runs: [newer, lastUsable, old, veryOld], currentPaths: [] }, { now, inspect: async (path) => map.get(path) });
  assert.deepEqual(plan.candidates.map((entry) => entry.path).sort(), [old.manifest, veryOld.artifact_path, veryOld.manifest].sort());
});

test("the grace period protects a newly written copy of a superseded file", async () => {
  const current = scan("12");
  const old = scan("09");
  const plan = await planContainerArtifactRetention(root, { runs: [current, old], currentPaths: [] }, {
    now, inspect: async () => ({ size: 20, mtimeMs: now - 1_000 })
  });
  assert.deepEqual(plan.candidates, []);
});
