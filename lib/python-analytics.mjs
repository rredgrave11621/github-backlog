import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = fileURLToPath(new URL("../", import.meta.url));
const PYTHON_BIN = process.env.PYTHON_BIN || "python3";
const configuredTimeout = Number(process.env.PYTHON_MODEL_TIMEOUT_MS);
const TIMEOUT_MS = Number.isSafeInteger(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 10_000;

export function runAnalytics(operation, fields) {
  const input = JSON.stringify({ operation, ...fields });
  return new Promise((resolve, reject) => {
    const child = execFile(PYTHON_BIN, ["-B", "-m", "models.analytics"], {
      cwd: PROJECT_ROOT,
      encoding: "utf8",
      maxBuffer: 1_048_576,
      timeout: TIMEOUT_MS,
      killSignal: "SIGKILL"
    }, (error, stdout, stderr) => {
      if (error) {
        const inputError = error.code === 2 && stderr.match(/^Analytics input error: ([^\r\n]+)/);
        reject(new Error(inputError ? inputError[1] : "Python analytics could not complete the request.", { cause: error }));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error("Python analytics returned invalid JSON."));
      }
    });
    // Early process termination can close stdin; execFile reports the underlying failure.
    child.stdin.on("error", () => {});
    child.stdin.end(input, "utf8");
  });
}
