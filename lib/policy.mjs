import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const defaultPolicyPath = fileURLToPath(new URL("../config/backlog-policy.json", import.meta.url));
const LEVELS = ["warn", "crit", "nuke"];

function positiveNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function validatePolicy(policy) {
  const errors = [];
  if (!Number.isInteger(policy?.version) || policy.version < 1) errors.push("version must be a positive integer");
  for (const level of LEVELS) {
    if (!positiveNumber(policy?.severity?.[level]?.minimumAgeDays)) errors.push(`severity.${level}.minimumAgeDays must be positive`);
    if (!positiveNumber(policy?.severity?.[level]?.points)) errors.push(`severity.${level}.points must be positive`);
  }
  if (policy?.severity?.warn?.minimumAgeDays >= policy?.severity?.crit?.minimumAgeDays) errors.push("WARN age must be below CRIT age");
  if (policy?.severity?.crit?.minimumAgeDays >= policy?.severity?.nuke?.minimumAgeDays) errors.push("CRIT age must be below NUKE age");
  if (!positiveNumber(policy?.ghost?.multiplier)) errors.push("ghost.multiplier must be positive");
  if (!Array.isArray(policy?.ghost?.bots) || !policy.ghost.bots.length) errors.push("ghost.bots must contain at least one login");
  if (!Array.isArray(policy?.repositories?.zeroTolerance?.exactNames)) errors.push("zeroTolerance.exactNames must be an array");
  if (!positiveNumber(policy?.repositories?.zeroTolerance?.multiplier)) errors.push("zeroTolerance.multiplier must be positive");
  if (!LEVELS.includes(policy?.repositories?.zeroTolerance?.minimumSeverity)) errors.push("zeroTolerance.minimumSeverity is invalid");
  if (!Array.isArray(policy?.repositories?.lenient?.nameTokens)) errors.push("lenient.nameTokens must be an array");
  if (!positiveNumber(policy?.repositories?.lenient?.multiplier)) errors.push("lenient.multiplier must be positive");
  for (const field of ["testPathPatterns", "excludedPathPatterns", "testCommandPatterns", "nonTestCommandPatterns", "runnerStepPatterns"]) {
    const patterns = policy?.testHealth?.[field];
    if (!Array.isArray(patterns) || !patterns.length) {
      errors.push(`testHealth.${field} must contain at least one regular expression`);
      continue;
    }
    for (const pattern of patterns) {
      try { new RegExp(pattern, "i"); } catch { errors.push(`testHealth.${field} contains an invalid regular expression`); }
    }
  }
  if (errors.length) throw new Error(`Invalid backlog policy: ${errors.join("; ")}`);
  return policy;
}

export function loadPolicy(path = process.env.POLICY_FILE || defaultPolicyPath) {
  try {
    const policy = JSON.parse(readFileSync(path, "utf8"));
    validatePolicy(policy);
    return Object.freeze({ ...policy, path });
  } catch (error) {
    throw new Error(`Unable to load backlog policy from ${path}: ${error.message}`);
  }
}

export function classifyRepository(repository, policy) {
  const name = repository.split("/").pop()?.toLowerCase() || "";
  const zero = policy.repositories.zeroTolerance;
  if (zero.exactNames.some((entry) => entry.toLowerCase() === name)) {
    return {
      tier: "zero",
      label: zero.label,
      multiplier: zero.multiplier,
      minimumSeverity: zero.minimumSeverity
    };
  }

  const lenient = policy.repositories.lenient;
  const matchesLenient = lenient.nameTokens.some((token) => {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[-_.])${escaped}([-_.]|$)`, "i").test(name);
  });
  if (matchesLenient) {
    return { tier: "lenient", label: lenient.label, multiplier: lenient.multiplier };
  }
  return { tier: "standard", label: "Standard", multiplier: 1 };
}

export function publicPolicy(policy) {
  const { path: _path, ...safe } = policy;
  return safe;
}
