import { Writable } from "node:stream";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { createJournalClient } from "../src/journal/client.js";
import { registerJournalRoutes } from "../src/routes/journal.js";
import { createTestDb, type TestDb } from "../src/test-helpers/db.js";

const KEY = "test-admin-key-0123456789-0123456789";
const TOKEN = "mj_" + "a".repeat(64);
const LOCKED = "ledger 1 dikunci: buat user dan regenerate token di ledger 1 butuh ADMIN_ALLOW_PRIMARY_LEDGER=true di backend";
const user = { id: 7, name: "budi", ledger_id: 2, active: true, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" };
const ledger = {
  id: 2,
  name: "Family",
  created_at: "2026-01-01T00:00:00Z",
  recipients: ["a@example.com"],
  recipients_count: 1,
  recipients_locked: false,
};

interface Seen {
  method: string;
  url: string;
  authorization: string | undefined;
  body: string;
}

// Fake Journal admin API on a real socket, so headers and bodies are checked as sent.
let fake: Server;
let fakeUrl: string;
let seen: Seen[] = [];
let reply: { status: number; body: unknown } = { status: 200, body: {} };

beforeAll(async () => {
  fake = createServer((req: IncomingMessage, res) => {
    let body = "";
    req.on("data", (chunk) => (body += String(chunk)));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", authorization: req.headers.authorization, body });
      res.writeHead(reply.status, { "Content-Type": "application/json" });
      res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
});

afterAll(() => {
  fake.close();
});

const json = { "content-type": "application/json" };

describe("journal routes", () => {
  let testDb: TestDb;
  let app: FastifyInstance;

  beforeEach(() => {
    seen = [];
    reply = { status: 200, body: {} };
    testDb = createTestDb();
    app = buildApp({ sqlite: testDb.sqlite, db: testDb.db, logLevel: "silent", journalClient: createJournalClient({ baseUrl: fakeUrl, adminKey: KEY }) });
  });

  afterEach(async () => {
    await app.close();
    testDb.close();
  });

  it("lists ledgers and users with the admin key, dropping unknown upstream fields", async () => {
    reply = { status: 200, body: { ledgers: [ledger] } };
    const ledgers = await app.inject({ url: "/api/v1/journal/ledgers" });
    expect(ledgers.json()).toEqual({ ledgers: [ledger] });

    reply = { status: 200, body: { users: [{ ...user, token_hash: "deadbeef" }] } };
    const users = await app.inject({ url: "/api/v1/journal/users" });
    expect(users.json()).toEqual({ users: [user] });
    expect(seen.map((s) => [s.method, s.url, s.authorization])).toEqual([
      ["GET", "/admin/ledgers", `Bearer ${KEY}`],
      ["GET", "/admin/users", `Bearer ${KEY}`],
    ]);
  });

  it("never forwards addresses of a locked ledger, and accepts a backend without recipient fields", async () => {
    const old = { id: 3, name: "Old", created_at: ledger.created_at };
    reply = { status: 200, body: { ledgers: [{ ...ledger, id: 1, recipients: ["owner@example.com"], recipients_locked: true }, old] } };
    const res = await app.inject({ url: "/api/v1/journal/ledgers" });
    expect(res.json()).toEqual({ ledgers: [{ ...ledger, id: 1, recipients: null, recipients_locked: true }, old] });
    expect(res.body).not.toContain("owner@example.com");
  });

  const recipientsUrl = "/api/v1/journal/ledgers/2/recipients";

  it.each([[["a@example.com", "b@example.com"]], [[] as string[]]])("replaces report recipients (%j)", async (recipients) => {
    const updated = { ...ledger, recipients, recipients_count: recipients.length };
    reply = { status: 200, body: updated };
    const res = await app.inject({ method: "PUT", url: recipientsUrl, headers: json, payload: { recipients } });
    expect(res.json()).toEqual(updated);
    expect(seen[0]).toMatchObject({ method: "PUT", url: "/admin/ledgers/2/recipients", body: JSON.stringify({ recipients }) });
  });

  it.each([{}, { recipients: null }, { recipients: "a@example.com" }, { recipients: ["x".repeat(255)] }])(
    "does not send invalid recipients upstream (%#)",
    async (payload) => {
      const res = await app.inject({ method: "PUT", url: recipientsUrl, headers: json, payload });
      expect(res.statusCode).toBe(400);
      expect(seen).toHaveLength(0);
    },
  );

  it.each([
    [400, "invalid email address in recipients", 400, "invalid email address"],
    [403, LOCKED, 403, "ADMIN_ALLOW_PRIMARY_LEDGER=true"],
    [404, "ledger not found", 404, "ledger not found"],
  ])("reports upstream %s for recipients", async (status, error, expected, text) => {
    reply = { status, body: { error } };
    const res = await app.inject({ method: "PUT", url: recipientsUrl, headers: json, payload: { recipients: ["bad"] } });
    expect(res.statusCode).toBe(expected);
    expect(res.json<{ message: string }>().message).toContain(text);
  });

  it("creates a ledger", async () => {
    reply = { status: 201, body: ledger };
    const res = await app.inject({ method: "POST", url: "/api/v1/journal/ledgers", headers: json, payload: { name: "  Family " } });
    expect(res.statusCode).toBe(201);
    expect(seen[0]).toMatchObject({ method: "POST", url: "/admin/ledgers", body: JSON.stringify({ name: "Family" }) });
  });

  it("creates a user and returns the token once, uncached", async () => {
    reply = { status: 201, body: { user, token: TOKEN } };
    const res = await app.inject({ method: "POST", url: "/api/v1/journal/users", headers: json, payload: { name: "budi", ledgerId: 2 } });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ user, token: TOKEN });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(seen[0]?.body).toBe(JSON.stringify({ name: "budi", ledger_id: 2 }));
  });

  it("deactivates and regenerates", async () => {
    reply = { status: 200, body: { ...user, active: false } };
    const off = await app.inject({ method: "POST", url: "/api/v1/journal/users/7/deactivate", headers: json, payload: {} });
    expect(off.json()).toMatchObject({ user: { id: 7, active: false } });

    reply = { status: 200, body: { user, token: TOKEN } };
    const regen = await app.inject({ method: "POST", url: "/api/v1/journal/users/7/token", headers: json, payload: {} });
    expect(regen.json()).toEqual({ user, token: TOKEN });
    expect(seen.map((s) => s.url)).toEqual(["/admin/users/7/deactivate", "/admin/users/7/token"]);
  });

  it.each([
    ["/api/v1/journal/users", { name: "budi", ledgerId: 1 }],
    ["/api/v1/journal/users/1/token", {}],
  ])("explains the primary ledger lock (%s)", async (url, payload) => {
    reply = { status: 403, body: { error: LOCKED } };
    const res = await app.inject({ method: "POST", url, headers: json, payload });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: "primary_ledger_locked" });
    expect(res.json<{ message: string }>().message).toContain("ADMIN_ALLOW_PRIMARY_LEDGER=true");
  });

  it.each([
    [409, { error: "name already exists" }, 409, "name already exists"],
    [404, { error: "ledger not found" }, 404, "ledger not found"],
    [401, { error: "unauthorized" }, 502, "rejected ADMIN_API_KEY"],
    [429, { error: "too many" }, 429, "rate limiting"],
    [500, { error: "internal error" }, 502, "answered 500"],
    [200, "<html>", 502, "unexpected response"],
  ])("maps upstream %s", async (status, body, expected, text) => {
    reply = { status, body };
    const res = await app.inject({ method: "POST", url: "/api/v1/journal/ledgers", headers: json, payload: { name: "x" } });
    expect(res.statusCode).toBe(expected);
    expect(res.json<{ message: string }>().message).toContain(text);
    expect(res.body).not.toContain(KEY);
  });

  it.each([
    ["/api/v1/journal/ledgers", { name: " " }],
    ["/api/v1/journal/ledgers", { name: "x".repeat(101) }],
    ["/api/v1/journal/users", { name: "a" }],
    ["/api/v1/journal/users/abc/deactivate", {}],
  ])("rejects invalid input without calling Journal (%s)", async (url, payload) => {
    const res = await app.inject({ method: "POST", url, headers: json, payload });
    expect(res.statusCode).toBe(400);
    expect(seen).toHaveLength(0);
  });

  describe("cross-site protection", () => {
    const writes = [
      ["POST", "/api/v1/journal/ledgers"],
      ["PUT", "/api/v1/journal/ledgers/2/recipients"],
      ["POST", "/api/v1/journal/users"],
      ["POST", "/api/v1/journal/users/7/deactivate"],
      ["POST", "/api/v1/journal/users/7/token"],
    ] as const;

    it.each(writes)("%s %s requires a JSON content type", async (method, url) => {
      const bodyless = await app.inject({ method, url });
      const text = await app.inject({ method, url, headers: { "content-type": "text/plain" }, payload: "{}" });
      expect([bodyless.statusCode, text.statusCode]).toEqual([415, 415]);
      expect(seen).toHaveLength(0);
    });

    it.each(writes)("%s %s rejects a foreign Origin", async (method, url) => {
      for (const origin of ["http://evil.example", "null", "http://192.168.1.5:9999"]) {
        const res = await app.inject({ method, url, headers: { ...json, origin, host: "192.168.1.5:8085" }, payload: {} });
        expect(res.statusCode).toBe(403);
      }
      expect(seen).toHaveLength(0);
    });

    it("accepts a same-origin request", async () => {
      reply = { status: 201, body: ledger };
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/journal/ledgers",
        headers: { ...json, origin: "http://192.168.1.5:8085", host: "192.168.1.5:8085" },
        payload: { name: "Family" },
      });
      expect(res.statusCode).toBe(201);
    });
  });

  it("reports 'not configured' while the rest of the API keeps working", async () => {
    await app.close();
    app = buildApp({ sqlite: testDb.sqlite, db: testDb.db, logLevel: "silent" });
    const res = await app.inject({ url: "/api/v1/journal/users" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: "journal_not_configured" });
    expect((await app.inject({ url: "/api/v1/summary" })).statusCode).toBe(200);
  });

  it("reports an unreachable Journal, warning that a write may have applied", async () => {
    await app.close();
    app = buildApp({
      sqlite: testDb.sqlite,
      db: testDb.db,
      logLevel: "silent",
      journalClient: createJournalClient({ baseUrl: "http://127.0.0.1:1", adminKey: KEY }),
    });
    const read = await app.inject({ url: "/api/v1/journal/users" });
    expect(read.statusCode).toBe(502);
    expect(read.json()).toMatchObject({ error: "journal_unreachable" });
    expect(read.body).not.toContain("may or may not");

    const write = await app.inject({ method: "POST", url: "/api/v1/journal/users/7/token", headers: json, payload: {} });
    expect(write.body).toContain("may or may not");
  });

  it("never logs the admin key or a token, including on failures", async () => {
    let logs = "";
    const stream = new Writable({
      write(chunk, _enc, done) {
        logs += String(chunk);
        done();
      },
    });
    const logged = Fastify({ logger: { level: "trace", stream } });
    registerJournalRoutes(logged, createJournalClient({ baseUrl: fakeUrl, adminKey: KEY }));

    reply = { status: 201, body: { user, token: TOKEN } };
    await logged.inject({ method: "POST", url: "/api/v1/journal/users", headers: json, payload: { name: "budi", ledgerId: 2 } });
    reply = { status: 201, body: { token: TOKEN } }; // malformed: must not be echoed or logged
    const bad = await logged.inject({ method: "POST", url: "/api/v1/journal/users", headers: json, payload: { name: "budi", ledgerId: 2 } });
    // A key with a newline makes fetch itself throw, with the header value in its message.
    const broken = Fastify({ logger: { level: "trace", stream } });
    registerJournalRoutes(broken, createJournalClient({ baseUrl: fakeUrl, adminKey: `${KEY}\nx` }));
    const failed = await broken.inject({ url: "/api/v1/journal/users" });
    await logged.close();
    await broken.close();

    expect(failed.statusCode).toBe(502);
    expect(failed.body).not.toContain(KEY);
    expect(bad.body).not.toContain(TOKEN);
    expect(logs).toContain("journal admin request failed");
    expect(logs).not.toContain(KEY);
    expect(logs).not.toContain(TOKEN);
  });
});
