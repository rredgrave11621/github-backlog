export function sendJson(response, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers
  });
  response.end(body);
}

export function readCookie(header, name) {
  for (const cookie of String(header || "").split(";")) {
    const [key, ...parts] = cookie.trim().split("=");
    if (key !== name) continue;
    try {
      return decodeURIComponent(parts.join("="));
    } catch {
      return "";
    }
  }
  return "";
}

export async function readJsonBody(request, maximumBytes = 4096) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > maximumBytes) throw new Error("Request body is too large.");
    chunks.push(buffer);
  }
  if (!bytes) return {};
  try {
    return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
  } catch {
    throw new Error("Request body must be valid JSON.");
  }
}

export function withRequestErrorBoundary(handleRequest, reportError) {
  return async (request, response) => {
    try {
      await handleRequest(request, response);
    } catch (error) {
      reportError(error);
      if (response.writableEnded || response.destroyed) return;
      if (response.headersSent) response.destroy();
      else sendJson(response, 500, { error: "Unexpected server error." });
    }
  };
}
