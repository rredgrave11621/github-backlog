import { createHash, timingSafeEqual } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";

function jsonText(value) {
  if (typeof value === "string") return value;
  return JSON.stringify(value ?? null);
}

export function encodeReportPayload(value) {
  const text = jsonText(value);
  const bytes = Buffer.byteLength(text);
  return {
    gzip: gzipSync(text, { level: 6 }),
    sha256: createHash("sha256").update(text).digest(),
    bytes,
    text
  };
}

function hashBuffer(value) {
  if (!value) return null;
  if (Buffer.isBuffer(value)) return value;
  return Buffer.from(value);
}

export function decodeReportPayload({ report_json: reportJson, report_gzip: reportGzip, report_sha256: expectedHash } = {}) {
  let text;
  if (reportGzip) text = gunzipSync(Buffer.from(reportGzip)).toString("utf8");
  else if (reportJson !== null && reportJson !== undefined) text = jsonText(reportJson);
  else throw new Error("Stored report has no readable payload.");

  const expected = hashBuffer(expectedHash);
  if (expected) {
    const actual = createHash("sha256").update(text).digest();
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      throw new Error("Stored report payload failed its SHA-256 integrity check.");
    }
  }
  return JSON.parse(text);
}
