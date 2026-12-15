// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

// Standalone probe for the disposable Compose web endpoint (no Import workload).
import assert from "node:assert/strict";
import { request } from "@playwright/test";

const port = process.env.HOLOTES_HOST_PORT;
const password = process.env.HOLOTES_E2E_PASSWORD;
assert(port && /^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65535);
assert(password, "Missing ephemeral fixture password");
const origin = "https://localhost:" + port;
const api = await request.newContext({
  baseURL: origin,
  ignoreHTTPSErrors: true,
  maxRedirects: 0,
});

async function auth() {
  const response = await api.get("/api/v1/auth/csrf");
  assert.equal(response.status(), 200);
  const { csrf_token } = await response.json();
  assert(typeof csrf_token === "string" && csrf_token.length > 0);
  return { origin, "x-csrf-token": csrf_token };
}

let stage = "login";
try {
  const login = await api.post("/api/v1/auth/login", {
    headers: await auth(),
    data: { login: "e2e-admin", password },
  });
  assert.equal(login.status(), 200);
  const headers = await auth();
  const data = Buffer.alloc(48 * 1024 * 1024 + 1);
  const ids = new Set();
  for (let attempt = 1; attempt <= 5; attempt++) {
    stage = "upload #" + attempt;
    const response = await api.post("/api/v1/imports/previews", {
      headers: {
        ...headers,
        "content-type": "application/octet-stream",
        "content-length": String(data.length),
        "x-filename": "limit.csv",
      },
      data,
      timeout: 100_000,
    });
    const h = response.headers();
    const id = h["x-request-id"];
    stage += " HTTP " + response.status();
    assert.equal(response.status(), 413);
    assert.match(id, /^[0-9a-f]{32}$/);
    assert(!ids.has(id));
    ids.add(id);
    assert.equal(h["cache-control"], "no-store");
    assert.equal(h["x-frame-options"], "DENY");
    assert.match(h["content-type"], /^application\/json(?:;|$)/i);
    assert.deepEqual(await response.json(), { code: "file_too_large" });
    console.log(JSON.stringify({ attempt, status: 413, requestId: id }));
  }
} catch (error) {
  // Playwright transport errors may include cookies and CSRF headers.
  throw new Error(
    "Caddy " +
      stage +
      " failed: " +
      (error instanceof assert.AssertionError
        ? error.operator
        : "request or JSON"),
  );
} finally {
  await api.dispose();
}
