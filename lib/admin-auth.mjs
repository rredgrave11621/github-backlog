import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { withMariaDbConnection, withMariaDbTransaction } from "./mariadb.mjs";

const scrypt = promisify(scryptCallback);
const USERNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{2,63}$/;
const DEFAULT_SESSION_HOURS = 8;
const dummyPasswordHash = hashAdminPassword("unused-admin-password-123");

export function validateAdminUsername(value) {
  const username = String(value || "").trim();
  if (!USERNAME_PATTERN.test(username)) throw new Error("Admin username must be 3–64 letters, numbers, dots, dashes, or underscores.");
  return username;
}

export function validateAdminPassword(value) {
  const password = String(value || "");
  if (password.length < 12 || password.length > 128) throw new Error("Admin password must be 12–128 characters.");
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) throw new Error("Admin password must contain at least one letter and one number.");
  return password;
}

export async function hashAdminPassword(value) {
  const password = validateAdminPassword(value);
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString("base64url")}$${Buffer.from(derived).toString("base64url")}`;
}

export async function verifyAdminPassword(value, encoded) {
  try {
    const [algorithm, cost, blockSize, parallelization, saltText, hashText] = String(encoded || "").split("$");
    if (algorithm !== "scrypt") return false;
    const expected = Buffer.from(hashText, "base64url");
    const actual = Buffer.from(await scrypt(String(value || ""), Buffer.from(saltText, "base64url"), expected.length, {
      N: Number(cost), r: Number(blockSize), p: Number(parallelization)
    }));
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function sessionHash(token) {
  return createHash("sha256").update(String(token || "")).digest("hex");
}

function sessionHours(env = process.env) {
  const parsed = Number(env.ADMIN_SESSION_HOURS || DEFAULT_SESSION_HOURS);
  return Number.isFinite(parsed) && parsed >= 1 && parsed <= 168 ? parsed : DEFAULT_SESSION_HOURS;
}

async function createSession(connection, adminUserId) {
  const token = randomBytes(32).toString("base64url");
  const hours = sessionHours();
  await connection.query(
    "INSERT INTO admin_sessions (token_hash, admin_user_id, expires_at) VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? HOUR))",
    [sessionHash(token), adminUserId, hours]
  );
  return { token, maxAgeSeconds: hours * 3600 };
}

export async function getAdminSession(token) {
  return withMariaDbConnection(async (connection) => {
    await connection.query("DELETE FROM admin_sessions WHERE expires_at <= UTC_TIMESTAMP(3)");
    const configuredRows = await connection.query("SELECT COUNT(*) AS total FROM admin_users");
    const configured = Number(configuredRows[0].total) > 0;
    if (!configured || !token) return { configured, authenticated: false, username: null };
    const rows = await connection.query(
      `SELECT u.username
       FROM admin_sessions s
       JOIN admin_users u ON u.id = s.admin_user_id
       WHERE s.token_hash = ? AND s.expires_at > UTC_TIMESTAMP(3)`,
      [sessionHash(token)]
    );
    if (!rows.length) return { configured, authenticated: false, username: null };
    await connection.query("UPDATE admin_sessions SET last_seen_at = UTC_TIMESTAMP(3) WHERE token_hash = ?", [sessionHash(token)]);
    return { configured, authenticated: true, username: rows[0].username };
  });
}

export async function setupAdmin({ username, password }) {
  const normalizedUsername = validateAdminUsername(username);
  const passwordHash = await hashAdminPassword(password);
  return withMariaDbTransaction(async (connection) => {
    const existing = await connection.query("SELECT id FROM admin_users LIMIT 1 FOR UPDATE");
    if (existing.length) throw new Error("Administrator setup is already complete.");
    const result = await connection.query("INSERT INTO admin_users (username, password_hash) VALUES (?, ?)", [normalizedUsername, passwordHash]);
    return { username: normalizedUsername, ...(await createSession(connection, Number(result.insertId))) };
  });
}

export async function loginAdmin({ username, password }) {
  const normalizedUsername = validateAdminUsername(username);
  return withMariaDbTransaction(async (connection) => {
    const rows = await connection.query("SELECT id, username, password_hash FROM admin_users WHERE username = ?", [normalizedUsername]);
    // Always perform the expensive password check, including for an unknown
    // username, so response timing does not disclose configured admin names.
    const validPassword = await verifyAdminPassword(password, rows[0]?.password_hash || await dummyPasswordHash);
    if (!rows.length || !validPassword) throw new Error("Invalid administrator username or password.");
    return { username: rows[0].username, ...(await createSession(connection, Number(rows[0].id))) };
  });
}

export async function logoutAdmin(token) {
  if (!token) return;
  await withMariaDbConnection((connection) => connection.query("DELETE FROM admin_sessions WHERE token_hash = ?", [sessionHash(token)]));
}
