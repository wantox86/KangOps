import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { isAllowedHost, parseAllowedHosts } from "../src/routes/hostGuard.js";
import { createTestDb, type TestDb } from "../src/test-helpers/db.js";

describe("host header allowlist", () => {
  let testDb: TestDb;
  let app: FastifyInstance;

  beforeEach(() => {
    testDb = createTestDb();
    app = buildApp({ sqlite: testDb.sqlite, db: testDb.db, logLevel: "silent", allowedHosts: parseAllowedHosts(" MacMini.local, ,ops.lan") });
  });

  afterEach(async () => {
    await app.close();
    testDb.close();
  });

  it.each([
    "127.0.0.1:3001",
    "192.168.1.5:8085",
    "192.168.1.5",
    "[::1]:8085",
    "[fd00::5]",
    "localhost",
    "LOCALHOST:5173",
    "macmini.local:8085",
    "ops.lan",
  ])("allows %s", async (host) => {
    const res = await app.inject({ url: "/healthz", headers: { host } });
    expect(res.statusCode).toBe(200);
  });

  it.each([
    "evil.example",
    "evil.example:8085",
    "192.168.1.5.evil.example",
    "localhost.evil.example",
    "sub.ops.lan",
    "api:3001",
    "[evil.example]:8085",
    "192.168.1.5:8085@evil.example",
  ])("rejects %j", async (host) => {
    const res = await app.inject({ url: "/healthz", headers: { host } });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: "host_not_allowed" });
  });

  // inject() fills in a default Host, so the missing/empty cases are checked directly.
  it("rejects a missing or empty Host", () => {
    expect(isAllowedHost(undefined, new Set())).toBe(false);
    expect(isAllowedHost("", new Set())).toBe(false);
  });

  it("covers reads, writes and unknown paths for a rebound page", async () => {
    const headers = { host: "evil.example", origin: "http://evil.example", "content-type": "application/json" };
    for (const [method, url] of [
      ["GET", "/api/v1/summary"],
      ["GET", "/api/v1/journal/users"],
      ["POST", "/api/v1/journal/users/1/token"],
      ["POST", "/api/v1/containers/c1/stop"],
      ["GET", "/nope"],
    ] as const) {
      const res = await app.inject({ method, url, headers });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
    }
  });
});
