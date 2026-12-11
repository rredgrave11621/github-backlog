import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { readCookie, readJsonBody, withRequestErrorBoundary } from "../lib/http-request.js";

test("malformed cookie encoding is treated as a missing session", () => {
  assert.equal(readCookie("other=1; session=hello%3Dworld", "session"), "hello=world");
  assert.equal(readCookie("session=%E0%A4%A", "session"), "");
  assert.equal(readCookie("other=1", "session"), "");
});

test("reads UTF-8 JSON split across chunks and enforces the byte limit", async () => {
  const body = Buffer.from(JSON.stringify({ displayName: "Tuấn" }));
  const chunks = Array.from(body, (byte) => Buffer.from([byte]));
  assert.deepEqual(await readJsonBody(Readable.from(chunks), body.length), { displayName: "Tuấn" });
  await assert.rejects(readJsonBody(Readable.from(chunks), body.length - 1), /too large/);
  await assert.rejects(readJsonBody(Readable.from(["{"])), /valid JSON/);
  assert.deepEqual(await readJsonBody(Readable.from([])), {});
});

test("unexpected route errors are logged internally and get a generic response", async () => {
  const internalError = new Error("internal detail");
  const errors = [];
  const handler = withRequestErrorBoundary(async () => { throw internalError; }, (error) => errors.push(error));
  const response = {
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = body; },
    destroy() { this.destroyed = true; }
  };
  await handler({}, response);
  assert.equal(response.status, 500);
  assert.equal(response.headers["Cache-Control"], "no-store");
  assert.deepEqual(JSON.parse(response.body), { error: "Unexpected server error." });
  assert.deepEqual(errors, [internalError]);

  const startedResponse = { ...response, body: null, headersSent: true };
  await handler({}, startedResponse);
  assert.equal(startedResponse.destroyed, true);
  assert.equal(startedResponse.body, null);
});
