import test from "node:test";
import assert from "node:assert/strict";
import { decodeReportPayload, encodeReportPayload } from "../lib/report-payload.mjs";

test("report payloads round-trip losslessly through gzip with an integrity hash", () => {
  const report = {
    org: "example",
    generatedAt: "2026-11-25T09:00:00.000Z",
    repeated: Array.from({ length: 50 }, () => ({ repository: "example/api", severity: "crit" }))
  };
  const encoded = encodeReportPayload(report);
  assert.ok(encoded.gzip.length < encoded.bytes);
  assert.deepEqual(decodeReportPayload({ report_gzip: encoded.gzip, report_sha256: encoded.sha256 }), report);
});

test("report payload reader remains compatible with legacy JSON rows", () => {
  assert.deepEqual(decodeReportPayload({ report_json: JSON.stringify({ legacy: true }) }), { legacy: true });
  assert.deepEqual(decodeReportPayload({ report_json: { legacy: true } }), { legacy: true });
});

test("report payload reader rejects corrupted compressed history", () => {
  const encoded = encodeReportPayload({ safe: true });
  const wrongHash = Buffer.alloc(32, 7);
  assert.throws(
    () => decodeReportPayload({ report_gzip: encoded.gzip, report_sha256: wrongHash }),
    /integrity check/
  );
});
