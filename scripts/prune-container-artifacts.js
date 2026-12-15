import { pruneContainerArtifacts } from "../lib/container-artifact-retention.js";
import { closeMariaDbPool } from "../lib/mariadb.js";

try {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--apply")) {
    throw new Error("Usage: node scripts/prune-container-artifacts.js [--apply]");
  }
  const result = await pruneContainerArtifacts({ dataDirectory: process.env.DATA_DIR || "data", apply: args[0] === "--apply" });
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(`[container-retention] ${error.message}`);
  process.exitCode = 1;
} finally {
  await closeMariaDbPool();
}
