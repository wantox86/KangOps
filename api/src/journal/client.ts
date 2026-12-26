import { z } from "zod";

// Client for the Monthly Journal internal admin API (Monthly-Journal release/v3.2.0,
// internal/handlers/admin.go). Server-side only: ADMIN_API_KEY must never reach the browser or
// the logs. That is why every failure below is turned into a fresh JournalError -- the original
// fetch error is deliberately dropped (undici can quote header values in its messages), and
// upstream bodies are reduced to whitelisted fields before they leave this file.

// The recipient fields arrived with MJ-9; optional so an older Journal backend still lists ledgers.
// A locked ledger's addresses are never forwarded, whatever the backend sends.
const ledgerSchema = z
  .object({
    id: z.number().int(),
    name: z.string(),
    created_at: z.string(),
    recipients: z.array(z.string()).nullable().optional(),
    recipients_count: z.number().int().nonnegative().optional(),
    recipients_locked: z.boolean().optional(),
  })
  .transform((ledger) => (ledger.recipients_locked ? { ...ledger, recipients: null } : ledger));
const userSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  ledger_id: z.number().int(),
  active: z.boolean(),
  created_at: z.string(),
  updated_at: z.string(),
});
const ledgerListSchema = z.object({ ledgers: z.array(ledgerSchema) });
const userListSchema = z.object({ users: z.array(userSchema) });
const userTokenSchema = z.object({ user: userSchema, token: z.string().min(1) });

export type Ledger = z.infer<typeof ledgerSchema>;
export type JournalUser = z.infer<typeof userSchema>;
export type UserWithToken = z.infer<typeof userTokenSchema>;

export class JournalError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "JournalError";
  }
}

export interface JournalClientOptions {
  baseUrl: string;
  adminKey: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface JournalClient {
  listLedgers(): Promise<Ledger[]>;
  createLedger(name: string): Promise<Ledger>;
  listUsers(): Promise<JournalUser[]>;
  createUser(name: string, ledgerId: number): Promise<UserWithToken>;
  deactivateUser(id: number): Promise<JournalUser>;
  regenerateToken(id: number): Promise<UserWithToken>;
  setRecipients(ledgerId: number, recipients: string[]): Promise<Ledger>;
}

const PRIMARY_LEDGER_MESSAGE =
  "Ledger 1 is locked by the Journal backend: creating users, regenerating tokens and changing report " +
  "recipients in ledger 1 requires ADMIN_ALLOW_PRIMARY_LEDGER=true on the Journal backend (enable it temporarily, then turn it off again).";

// A write that gets no usable answer may still have been applied upstream.
const UNKNOWN_OUTCOME =
  " The change may or may not have been applied: reload the list before retrying. A token issued this way is lost, so regenerate it.";

function upstreamMessage(body: unknown): string {
  const parsed = z.object({ error: z.string() }).safeParse(body);
  return parsed.success ? parsed.data.error.slice(0, 300) : "";
}

function toError(status: number, body: unknown): JournalError {
  const detail = upstreamMessage(body);
  if (status === 401) {
    return new JournalError(502, "journal_auth_failed", "The Journal backend rejected ADMIN_API_KEY. Check that KangOps and Journal use the same key.");
  }
  if (status === 403) {
    if (detail.includes("ADMIN_ALLOW_PRIMARY_LEDGER")) return new JournalError(403, "primary_ledger_locked", PRIMARY_LEDGER_MESSAGE);
    return new JournalError(403, "journal_forbidden", "The Journal backend refused this request.");
  }
  if (status === 429) {
    return new JournalError(429, "journal_rate_limited", "The Journal backend is rate limiting KangOps. Wait a minute and try again.");
  }
  if (status === 400 || status === 404 || status === 409) {
    return new JournalError(status, "journal_rejected", detail || `The Journal backend answered ${status}.`);
  }
  return new JournalError(502, "journal_error", `The Journal backend answered ${status}.`);
}

export function createJournalClient(options: JournalClientOptions): JournalClient {
  const base = options.baseUrl.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 5_000;
  const doFetch = options.fetchImpl ?? fetch;

  async function call<T>(method: "GET" | "POST" | "PUT", path: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>, body?: unknown): Promise<T> {
    const unknownOutcome = method === "GET" ? "" : UNKNOWN_OUTCOME;
    let status: number;
    let payload: unknown;
    try {
      const response = await doFetch(`${base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${options.adminKey}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = response.status;
      payload = await response.json().catch(() => null);
    } catch {
      throw new JournalError(502, "journal_unreachable", `Could not reach the Journal admin API.${unknownOutcome}`);
    }

    if (status < 200 || status >= 300) throw toError(status, payload);

    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      throw new JournalError(502, "journal_error", `The Journal backend sent an unexpected response.${unknownOutcome}`);
    }
    return parsed.data;
  }

  return {
    listLedgers: async () => (await call("GET", "/admin/ledgers", ledgerListSchema)).ledgers,
    createLedger: (name) => call("POST", "/admin/ledgers", ledgerSchema, { name }),
    listUsers: async () => (await call("GET", "/admin/users", userListSchema)).users,
    createUser: (name, ledgerId) => call("POST", "/admin/users", userTokenSchema, { name, ledger_id: ledgerId }),
    deactivateUser: (id) => call("POST", `/admin/users/${id}/deactivate`, userSchema),
    regenerateToken: (id) => call("POST", `/admin/users/${id}/token`, userTokenSchema),
    setRecipients: (ledgerId, recipients) => call("PUT", `/admin/ledgers/${ledgerId}/recipients`, ledgerSchema, { recipients }),
  };
}
