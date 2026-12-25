import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { JournalError, type JournalClient } from "../journal/client.js";

// Monthly Journal user management. KangOps has no login (owner's decision), so anyone who can
// reach the dashboard can use these routes; the only protection here is against *other websites*
// driving them through a LAN visitor's browser. Nothing is stored: every request is passed to the
// Journal admin API, and a new token goes straight back to the caller.

const nameSchema = z.string().trim().min(1).max(100);
const createLedgerSchema = z.object({ name: nameSchema });
const createUserSchema = z.object({ name: nameSchema, ledgerId: z.number().int().positive() });
// Address syntax is validated by the Journal backend; these are only size bounds.
const recipientsSchema = z.object({ recipients: z.array(z.string().max(254)).max(100) });
const idSchema = z.coerce.number().int().positive();

// Cross-site request guard. Requiring application/json makes any cross-origin browser request
// "non-simple", so it needs a CORS preflight, which this API never approves. The Origin check is
// the second layer: browsers always send it on cross-origin POSTs. Non-browser clients (curl)
// send no Origin and are allowed, the same as every other LAN client.
async function rejectCrossSite(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> {
  const contentType = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    return reply.code(415).send({ error: "unsupported_media_type", message: "Content-Type must be application/json" });
  }
  const origin = request.headers.origin;
  if (origin !== undefined) {
    let originHost: string | null = null;
    try {
      originHost = new URL(origin).host;
    } catch {
      // "null" or garbage: treated as cross-site.
    }
    if (originHost === null || originHost !== request.headers.host?.toLowerCase()) {
      return reply.code(403).send({ error: "cross_origin", message: "Cross-origin requests are not allowed" });
    }
  }
  return undefined;
}

export function registerJournalRoutes(app: FastifyInstance, client: JournalClient | undefined): void {
  async function run<T>(request: FastifyRequest, reply: FastifyReply, fn: (c: JournalClient) => Promise<T>): Promise<T | FastifyReply> {
    reply.header("Cache-Control", "no-store");
    if (!client) {
      return reply.code(503).send({
        error: "journal_not_configured",
        message: "Monthly Journal is not configured: set JOURNAL_ADMIN_URL and ADMIN_API_KEY for the KangOps API.",
      });
    }
    try {
      return await fn(client);
    } catch (err) {
      if (!(err instanceof JournalError)) throw err;
      request.log.warn({ code: err.code, statusCode: err.statusCode }, "journal admin request failed");
      return reply.code(err.statusCode).send({ error: err.code, message: err.message });
    }
  }

  const invalid = (reply: FastifyReply, message: string): FastifyReply => reply.code(400).send({ error: "invalid_request", message });
  const guarded = { preHandler: rejectCrossSite };

  app.get("/api/v1/journal/ledgers", (request, reply) => run(request, reply, async (c) => ({ ledgers: await c.listLedgers() })));
  app.get("/api/v1/journal/users", (request, reply) => run(request, reply, async (c) => ({ users: await c.listUsers() })));

  app.post("/api/v1/journal/ledgers", guarded, async (request, reply) => {
    const body = createLedgerSchema.safeParse(request.body);
    if (!body.success) return invalid(reply, "name is required (max 100 characters)");
    return run(request, reply, async (c) => {
      const ledger = await c.createLedger(body.data.name);
      return reply.code(201).send(ledger);
    });
  });

  app.put<{ Params: { id: string } }>("/api/v1/journal/ledgers/:id/recipients", guarded, async (request, reply) => {
    const id = idSchema.safeParse(request.params.id);
    const body = recipientsSchema.safeParse(request.body);
    if (!id.success) return invalid(reply, "invalid ledger id");
    if (!body.success) return invalid(reply, "recipients must be a list of email addresses");
    return run(request, reply, (c) => c.setRecipients(id.data, body.data.recipients));
  });

  app.post("/api/v1/journal/users", guarded, async (request, reply) => {
    const body = createUserSchema.safeParse(request.body);
    if (!body.success) return invalid(reply, "name (max 100 characters) and ledgerId are required");
    return run(request, reply, async (c) => {
      const created = await c.createUser(body.data.name, body.data.ledgerId);
      return reply.code(201).send(created);
    });
  });

  app.post<{ Params: { id: string } }>("/api/v1/journal/users/:id/deactivate", guarded, async (request, reply) => {
    const id = idSchema.safeParse(request.params.id);
    if (!id.success) return invalid(reply, "invalid user id");
    return run(request, reply, async (c) => ({ user: await c.deactivateUser(id.data) }));
  });

  app.post<{ Params: { id: string } }>("/api/v1/journal/users/:id/token", guarded, async (request, reply) => {
    const id = idSchema.safeParse(request.params.id);
    if (!id.success) return invalid(reply, "invalid user id");
    return run(request, reply, (c) => c.regenerateToken(id.data));
  });
}
