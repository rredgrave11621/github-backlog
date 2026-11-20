import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { renderBacklogMarkdown, renderTestHealthMarkdown } from "./report-renderers.mjs";

function safeName(value) {
  return value.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-|-$/g, "");
}

function timestamp(date = new Date()) {
  return date.toISOString().replaceAll(":", "").replace(/\.\d{3}Z$/, "Z");
}

function hash(content) {
  return createHash("sha256").update(content).digest("hex");
}

async function atomicWrite(path, content) {
  const temporary = `${path}.partial-${process.pid}`;
  await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
}

export async function writeCycleArtifacts({
  org,
  backlog,
  testHealth,
  summaries,
  dataDirectory = "data",
  generatedAt = new Date()
}) {
  const cycleId = `${safeName(org)}-${timestamp(generatedAt)}`;
  const outputRoot = resolve(dataDirectory);
  const cycleDirectoryRelative = join("cycles", cycleId);
  const cycleDirectory = join(outputRoot, cycleDirectoryRelative);
  await mkdir(cycleDirectory, { recursive: true });

  const artifacts = {
    "backlog.json": `${JSON.stringify(backlog, null, 2)}\n`,
    "test-health.json": `${JSON.stringify(testHealth, null, 2)}\n`,
    "summaries.json": `${JSON.stringify(summaries, null, 2)}\n`,
    "backlog.md": renderBacklogMarkdown(backlog, summaries),
    "test-health.md": renderTestHealthMarkdown(testHealth)
  };
  for (const [name, content] of Object.entries(artifacts)) await atomicWrite(join(cycleDirectory, name), content);

  const manifest = {
    version: 1,
    cycleId,
    org,
    generatedAt: generatedAt.toISOString(),
    schedule: "Monday 09:00 Asia/Ho_Chi_Minh",
    boundaries: {
      deterministic: ["backlog.json", "test-health.json"],
      modelWritten: ["summaries.json"],
      rendered: ["backlog.md", "test-health.md"]
    },
    artifacts: Object.fromEntries(Object.entries(artifacts).map(([name, content]) => [name, {
      sha256: hash(content),
      bytes: Buffer.byteLength(content)
    }]))
  };
  await atomicWrite(join(cycleDirectory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  await atomicWrite(join(outputRoot, `${cycleId}.json`), artifacts["backlog.json"]);
  await atomicWrite(join(outputRoot, `test-health-${cycleId}.json`), artifacts["test-health.json"]);
  await atomicWrite(join(outputRoot, "latest-cycle.json"), `${JSON.stringify({ cycleId, cycleDirectory: cycleDirectoryRelative, manifest }, null, 2)}\n`);
  return { cycleId, cycleDirectory, manifest };
}
