import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = fileURLToPath(new URL("../", import.meta.url));
const PYTHON_BIN = process.env.PYTHON_BIN || "python3";
const MODEL_TIMEOUT_MS = Number(process.env.PYTHON_MODEL_TIMEOUT_MS || 10_000);

/**
 * Thin runtime bridge to the Python prediction model.
 *
 * The model owns every forecast calculation. This adapter only transfers JSON
 * so the existing synchronous history builders can keep their public contract.
 */
export function forecastDailyScores(daily, horizonDays = 7) {
  const payload = JSON.stringify({ daily, horizonDays });
  const execution = spawnSync(PYTHON_BIN, ["-m", "models.neglect_score", payload], {
    cwd: PROJECT_ROOT,
    encoding: "utf8",
    maxBuffer: 1_048_576,
    timeout: MODEL_TIMEOUT_MS
  });

  if (execution.status !== 0) {
    const details = execution.error?.message || execution.stderr.trim() || `process exited with status ${execution.status}`;
    throw new Error(`Python neglect-score model failed: ${details}`);
  }

  try {
    return JSON.parse(execution.stdout);
  } catch (error) {
    throw new Error(`Python neglect-score model returned invalid JSON: ${error.message}`);
  }
}
