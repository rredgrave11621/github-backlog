import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const TOKEN_VERSION = 1;
const DEFAULT_TOKEN_HOURS = 7 * 24;
export const acknowledgementHours = 24;

export function acknowledgementSecretPath(env = process.env) {
  if (env.ACKNOWLEDGEMENT_SECRET_FILE) return resolve(env.ACKNOWLEDGEMENT_SECRET_FILE);
  return resolve(env.DATA_DIR || "data", "acknowledgement-secret");
}

export async function loadAcknowledgementSecret(path = acknowledgementSecretPath(), env = process.env) {
  const configured = String(env.ACKNOWLEDGEMENT_SECRET || "").trim();
  if (configured) return configured;
  try {
    return (await readFile(path, "utf8")).trim();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await mkdir(dirname(path), { recursive: true });
  const generated = randomBytes(32).toString("base64url");
  try {
    await writeFile(path, `${generated}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return generated;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return (await readFile(path, "utf8")).trim();
  }
}

function signature(value, secret) {
  return createHmac("sha256", secret).update(value).digest("base64url");
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

function validatePayload(payload, referenceTime = new Date()) {
  if (payload?.v !== TOKEN_VERSION) throw new Error("This acknowledgement link uses an unsupported version.");
  if (!payload.org || !payload.actionKey || !payload.githubLogin || !payload.repository || !payload.kind || !Number.isInteger(payload.number)) {
    throw new Error("This acknowledgement link is incomplete.");
  }
  if (![payload.org, payload.actionKey, payload.githubLogin, payload.repository, payload.kind].every((value) => typeof value === "string" && value.length <= 255)) {
    throw new Error("This acknowledgement link contains invalid fields.");
  }
  if (payload.severity !== undefined && !["crit", "nuke"].includes(payload.severity)) {
    throw new Error("This acknowledgement link contains an invalid severity.");
  }
  if (payload.threadKey !== undefined && (typeof payload.threadKey !== "string" || payload.threadKey.length > 128)) {
    throw new Error("This acknowledgement link contains an invalid thread key.");
  }
  const expectedActionKey = [payload.githubLogin, payload.repository, payload.kind, payload.number].join(":");
  if (payload.actionKey !== expectedActionKey) throw new Error("This acknowledgement link contains mismatched item evidence.");
  if (!Number.isFinite(payload.iat) || !Number.isFinite(payload.exp) || payload.exp <= payload.iat) {
    throw new Error("This acknowledgement link has invalid timing information.");
  }
  const now = Math.floor(referenceTime.getTime() / 1000);
  if (payload.iat > now + 300) throw new Error("This acknowledgement link is not valid yet.");
  if (payload.exp < now) throw new Error("This acknowledgement link has expired. Use the newest reminder.");
  return payload;
}

export function signAcknowledgementToken(value, secret, {
  referenceTime = new Date(), tokenHours = DEFAULT_TOKEN_HOURS
} = {}) {
  if (!String(secret || "").trim()) throw new Error("An acknowledgement signing secret is required.");
  const issuedAt = Math.floor(referenceTime.getTime() / 1000);
  const payload = {
    v: TOKEN_VERSION,
    org: String(value.org),
    actionKey: String(value.actionKey),
    githubLogin: String(value.githubLogin),
    repository: String(value.repository),
    kind: String(value.kind),
    number: Number(value.number),
    title: String(value.title || "").slice(0, 160),
    ...(value.severity ? { severity: String(value.severity).toLowerCase() } : {}),
    ...(value.threadKey ? { threadKey: String(value.threadKey).slice(0, 128) } : {}),
    iat: issuedAt,
    exp: issuedAt + Math.max(1, Number(tokenHours) || DEFAULT_TOKEN_HOURS) * 3600
  };
  validatePayload(payload, referenceTime);
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encoded}.${signature(encoded, String(secret))}`;
}

export function verifyAcknowledgementToken(token, secret, { referenceTime = new Date() } = {}) {
  const [encoded, provided, extra] = String(token || "").split(".");
  if (!encoded || !provided || extra || !safeEqual(provided, signature(encoded, String(secret || "")))) {
    throw new Error("This acknowledgement link is invalid.");
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new Error("This acknowledgement link is invalid.");
  }
  return validatePayload(payload, referenceTime);
}

export async function createAcknowledgementUrl(baseUrl, value, options = {}) {
  let url;
  try {
    url = new URL(String(baseUrl || "").trim());
  } catch {
    return "";
  }
  if (!["http:", "https:"].includes(url.protocol)) return "";
  const secret = options.secret || await loadAcknowledgementSecret(options.path, options.env);
  const token = signAcknowledgementToken(value, secret, options);
  url.pathname = `${url.pathname.replace(/\/$/, "")}/acknowledge`;
  url.search = "";
  url.hash = "";
  url.searchParams.set("token", token);
  return url.toString();
}
