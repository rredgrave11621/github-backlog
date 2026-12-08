import { readFile } from "node:fs/promises";
import mariadb from "mariadb";

let poolPromise = null;

function integer(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function mariaDbConfigured(env = process.env) {
  if (env.STORAGE_DRIVER === "file") return false;
  return env.STORAGE_DRIVER === "mariadb" || Boolean(env.MARIADB_HOST);
}

export function mariaDbRequired(env = process.env) {
  return ["1", "true", "yes"].includes(String(env.MARIADB_REQUIRED || "").toLowerCase());
}

async function passwordFromEnvironment(env) {
  if (env.MARIADB_PASSWORD_FILE) return (await readFile(env.MARIADB_PASSWORD_FILE, "utf8")).trim();
  return env.MARIADB_PASSWORD || "";
}

export async function mariaDbConfig(env = process.env) {
  if (!mariaDbConfigured(env)) return null;
  const config = {
    host: env.MARIADB_HOST || "mariadb",
    port: integer(env.MARIADB_PORT, 3306),
    database: env.MARIADB_DATABASE || "backlog_atlas",
    user: env.MARIADB_USER || "backlog_atlas",
    password: await passwordFromEnvironment(env),
    connectionLimit: integer(env.MARIADB_CONNECTION_LIMIT, 6),
    connectTimeout: integer(env.MARIADB_CONNECT_TIMEOUT_MS, 10_000),
    acquireTimeout: integer(env.MARIADB_ACQUIRE_TIMEOUT_MS, 10_000),
    idleTimeout: integer(env.MARIADB_IDLE_TIMEOUT_SECONDS, 30),
    charset: "utf8mb4",
    timezone: "Z",
    bigIntAsNumber: true,
    insertIdAsNumber: true
  };
  if (!config.password) throw new Error("MARIADB_PASSWORD or MARIADB_PASSWORD_FILE is required when MariaDB storage is enabled.");
  return config;
}

export async function getMariaDbPool() {
  if (!mariaDbConfigured()) return null;
  if (!poolPromise) poolPromise = mariaDbConfig().then((config) => mariadb.createPool(config));
  return poolPromise;
}

export async function withMariaDbConnection(callback) {
  const pool = await getMariaDbPool();
  if (!pool) return null;
  let connection;
  try {
    connection = await pool.getConnection();
    return await callback(connection);
  } finally {
    if (connection) await connection.release();
  }
}

export async function withMariaDbTransaction(callback) {
  return withMariaDbConnection(async (connection) => {
    await connection.beginTransaction();
    try {
      const value = await callback(connection);
      await connection.commit();
      return value;
    } catch (error) {
      await connection.rollback();
      throw error;
    }
  });
}

export async function checkMariaDb() {
  if (!mariaDbConfigured()) return { configured: false, connected: false };
  try {
    const rows = await withMariaDbConnection((connection) => connection.query("SELECT DATABASE() AS database_name, VERSION() AS version"));
    return { configured: true, connected: true, database: rows[0].database_name, version: rows[0].version };
  } catch (error) {
    return { configured: true, connected: false, error: error.message };
  }
}

export async function closeMariaDbPool() {
  if (!poolPromise) return;
  const active = poolPromise;
  poolPromise = null;
  const pool = await active;
  await pool.end();
}
