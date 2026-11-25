import { closeMariaDbPool, withMariaDbConnection, withMariaDbTransaction } from "../lib/mariadb.mjs";
import { migrateMariaDb } from "../lib/mariadb-migrations.mjs";
import { decodeReportPayload, encodeReportPayload } from "../lib/report-payload.mjs";

const payloadTables = new Set(["backlog_reports", "test_health_reports", "summary_reports"]);

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

async function compactPayloadTable(table, batchSize) {
  if (!payloadTables.has(table)) throw new Error(`Unsupported payload table: ${table}`);
  let compacted = 0;
  while (true) {
    const rows = await withMariaDbConnection((connection) => connection.query(
      `SELECT run_id, report_json FROM ${table}
       WHERE report_json IS NOT NULL
       ORDER BY run_id
       LIMIT ?`,
      [batchSize]
    ));
    if (!rows.length) return compacted;
    await withMariaDbTransaction(async (connection) => {
      for (const row of rows) {
        const payload = encodeReportPayload(row.report_json);
        const verified = decodeReportPayload({ report_gzip: payload.gzip, report_sha256: payload.sha256 });
        if (JSON.stringify(verified) !== JSON.stringify(JSON.parse(payload.text))) {
          throw new Error(`${table} run ${row.run_id} failed lossless payload verification.`);
        }
        await connection.query(
          `UPDATE ${table}
           SET report_gzip = ?, report_sha256 = ?, report_bytes = ?, report_json = NULL
           WHERE run_id = ? AND report_json IS NOT NULL`,
          [payload.gzip, payload.sha256, payload.bytes, row.run_id]
        );
      }
    });
    compacted += rows.length;
    console.log(`${table}: ${compacted} payloads compressed and verified`);
  }
}

function utcDay(value) {
  return new Date(value).toISOString().slice(0, 10);
}

async function compactDerivedDetail(batchSize) {
  const rows = await withMariaDbConnection((connection) => connection.query(
    `SELECT c.id, c.organization_id, c.generated_at
     FROM collection_runs c
     JOIN backlog_reports r ON r.run_id = c.id
     WHERE c.status = 'completed' AND c.detail_indexed = TRUE
       AND r.report_gzip IS NOT NULL AND r.report_sha256 IS NOT NULL
     ORDER BY c.organization_id, c.generated_at DESC, c.id DESC`
  ));
  const retainedDays = new Set();
  const redundant = [];
  for (const row of rows) {
    const key = `${row.organization_id}:${utcDay(row.generated_at)}`;
    if (retainedDays.has(key)) redundant.push(Number(row.id));
    else retainedDays.add(key);
  }
  let compacted = 0;
  for (let offset = 0; offset < redundant.length; offset += batchSize) {
    const ids = redundant.slice(offset, offset + batchSize);
    const placeholders = ids.map(() => "?").join(",");
    await withMariaDbTransaction(async (connection) => {
      await connection.query(`DELETE FROM backlog_items WHERE run_id IN (${placeholders})`, ids);
      await connection.query(`UPDATE collection_runs SET detail_indexed = FALSE WHERE id IN (${placeholders})`, ids);
    });
    compacted += ids.length;
    console.log(`normalized detail: ${compacted}/${redundant.length} redundant run indexes removed; exact reports retained`);
  }
  return { compacted, retained: retainedDays.size };
}

export async function compactMariaDbHistory({ batchSize = 25, payloadOnly = false } = {}) {
  await migrateMariaDb();
  const payloads = {};
  for (const table of payloadTables) payloads[table] = await compactPayloadTable(table, batchSize);
  const detail = payloadOnly ? { compacted: 0, retained: null } : await compactDerivedDetail(Math.max(batchSize, 100));
  return { payloads, detail };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const batchIndex = process.argv.indexOf("--batch-size");
    const result = await compactMariaDbHistory({
      batchSize: positiveInteger(batchIndex >= 0 ? process.argv[batchIndex + 1] : process.env.MARIADB_COMPACTION_BATCH_SIZE, 25),
      payloadOnly: process.argv.includes("--payload-only")
    });
    console.log(`MariaDB history compaction complete: ${JSON.stringify(result)}`);
  } catch (error) {
    console.error(`MariaDB history compaction failed: ${error.message}`);
    process.exitCode = 1;
  } finally {
    await closeMariaDbPool();
  }
}
