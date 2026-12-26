import { useCallback, useEffect, useState } from "react";

// Monthly Journal user management. Talks only to kangops-api; the Journal admin key stays there.
// A new token lives in this component's state until dismissed or the page is left -- it is never
// written to storage, and nothing can show it again.

interface Ledger {
  id: number;
  name: string;
  // Absent on Journal backends older than MJ-9; null when the ledger is locked.
  recipients?: string[] | null;
  recipients_count?: number;
  recipients_locked?: boolean;
}

interface JournalUser {
  id: number;
  name: string;
  ledger_id: number;
  active: boolean;
}

interface NewToken {
  userName: string;
  token: string;
}

async function api<T>(url: string, body?: unknown, method: "POST" | "PUT" = "POST"): Promise<T> {
  const response = await fetch(
    url,
    body === undefined ? undefined : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
  );
  const payload = (await response.json().catch(() => null)) as { message?: string } | null;
  if (!response.ok) throw new Error(payload?.message ?? `KangOps API responded with ${response.status}`);
  if (payload === null) throw new Error("KangOps API sent an unreadable response");
  return payload as T;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : "Unknown error");

function Recipients({
  ledger,
  busy,
  onSave,
}: {
  ledger: Ledger;
  busy: boolean;
  onSave: (recipients: string[]) => Promise<boolean>;
}): React.JSX.Element | null {
  const [draft, setDraft] = useState<string | null>(null);
  const count = ledger.recipients_count;
  if (count === undefined) return null;
  const list = ledger.recipients ?? [];

  if (ledger.recipients_locked) {
    return (
      <p className="tagline">
        {count} report recipient(s). Read-only: this ledger is locked by the Journal backend, so addresses are hidden.
      </p>
    );
  }

  if (draft === null) {
    return (
      <p className="recipients">
        <span>
          {count} report recipient(s){list.length > 0 && `: ${list.join(", ")}`}
        </span>{" "}
        <button type="button" disabled={busy} onClick={() => setDraft(list.join("\n"))}>
          Edit recipients
        </button>
      </p>
    );
  }

  async function save(value: string): Promise<void> {
    const recipients = value
      .split(/[\n,;]/)
      .map((r) => r.trim())
      .filter(Boolean);
    if (recipients.length === 0 && !window.confirm(`Remove all report recipients of "${ledger.name}"? Its reports cannot be sent.`)) return;
    if (await onSave(recipients)) setDraft(null);
  }

  return (
    <form
      className="recipients"
      onSubmit={(e) => {
        e.preventDefault();
        void save(draft);
      }}
    >
      <textarea
        aria-label={`Report recipients for ${ledger.name}`}
        placeholder="one email address per line (max 20)"
        rows={4}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
      />
      <p className="control-actions">
        <button type="submit" disabled={busy}>
          Save recipients
        </button>{" "}
        <button type="button" disabled={busy} onClick={() => setDraft(null)}>
          Cancel
        </button>
      </p>
    </form>
  );
}

export function JournalPage({ onBack }: { onBack: () => void }): React.JSX.Element {
  const [data, setData] = useState<{ ledgers: Ledger[]; users: JournalUser[] } | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [newToken, setNewToken] = useState<NewToken | null>(null);
  const [ledgerName, setLedgerName] = useState("");
  const [userName, setUserName] = useState("");
  const [ledgerId, setLedgerId] = useState("");

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const [{ ledgers }, { users }] = await Promise.all([
        api<{ ledgers: Ledger[] }>("/api/v1/journal/ledgers"),
        api<{ users: JournalUser[] }>("/api/v1/journal/users"),
      ]);
      setData({ ledgers, users });
      setLoadError(null);
    } catch (err) {
      setData(null);
      setLoadError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Every write reloads the lists, including after a failure: a timed-out write may have applied.
  async function act(fn: () => Promise<void>): Promise<boolean> {
    setBusy(true);
    setActionError(null);
    let ok = true;
    try {
      await fn();
    } catch (err) {
      ok = false;
      setActionError(errorText(err));
    }
    await load();
    setBusy(false);
    return ok;
  }

  function saveRecipients(ledger: Ledger, recipients: string[]): Promise<boolean> {
    return act(async () => {
      await api(`/api/v1/journal/ledgers/${ledger.id}/recipients`, { recipients }, "PUT");
    });
  }

  function createLedger(): void {
    void act(async () => {
      await api("/api/v1/journal/ledgers", { name: ledgerName });
      setLedgerName("");
    });
  }

  function createUser(): void {
    void act(async () => {
      const created = await api<{ user: JournalUser; token: string }>("/api/v1/journal/users", {
        name: userName,
        ledgerId: Number(ledgerId),
      });
      setNewToken({ userName: created.user.name, token: created.token });
      setUserName("");
    });
  }

  function regenerate(user: JournalUser): void {
    if (!window.confirm(`Regenerate the token for "${user.name}"? The current token stops working immediately.`)) return;
    void act(async () => {
      const result = await api<{ user: JournalUser; token: string }>(`/api/v1/journal/users/${user.id}/token`, {});
      setNewToken({ userName: result.user.name, token: result.token });
    });
  }

  function deactivate(user: JournalUser): void {
    if (!window.confirm(`Deactivate "${user.name}"? Their token stops working and there is no reactivate action.`)) return;
    void act(async () => {
      await api(`/api/v1/journal/users/${user.id}/deactivate`, {});
    });
  }

  const ledgerLabel = (id: number): string => {
    const ledger = data?.ledgers.find((l) => l.id === id);
    return ledger ? `${ledger.name} (#${id})` : `#${id}`;
  };
  // One unread token at a time, so a second action cannot overwrite it.
  const tokenPending = newToken !== null;

  return (
    <main className="shell">
      <div className="portal-header">
        <button type="button" className="link-btn" onClick={onBack}>
          ← KangOps
        </button>
        <h1>Journal users</h1>
      </div>
      <p className="tagline">
        Monthly Journal ledgers (books) and users. KangOps has no login: anyone who can reach this page can manage them.
      </p>

      {newToken && (
        <div className="token-callout" role="status">
          <p>
            Token for <strong>{newToken.userName}</strong>. It is shown only once and KangOps does not keep it: copy it now.
          </p>
          <p>
            <code className="token-value">{newToken.token}</code>
          </p>
          <p className="control-actions">
            <button type="button" onClick={() => setNewToken(null)}>
              I have copied it, dismiss
            </button>
          </p>
        </div>
      )}

      {actionError && (
        <p className="error" role="alert">
          {actionError}
        </p>
      )}
      {loading && !data && <p>Loading Journal…</p>}
      {loadError && (
        <section className="ops-panel">
          <p className="error" role="alert">
            {loadError}
          </p>
          <p className="control-actions">
            <button type="button" disabled={loading} onClick={() => void load()}>
              Retry
            </button>
          </p>
        </section>
      )}

      {data && (
        <>
          <section className="ops-panel">
            <h3>Ledgers (books)</h3>
            {data.ledgers.length === 0 && <p className="tagline">No ledgers yet.</p>}
            <ul className="event-list">
              {data.ledgers.map((l) => (
                <li key={l.id}>
                  <strong>{l.name}</strong> (#{l.id}) — {data.users.filter((u) => u.ledger_id === l.id && u.active).length} active user(s)
                  <Recipients ledger={l} busy={busy} onSave={(recipients) => saveRecipients(l, recipients)} />
                </li>
              ))}
            </ul>
            <form
              className="form-row"
              onSubmit={(e) => {
                e.preventDefault();
                createLedger();
              }}
            >
              <input
                aria-label="New ledger name"
                placeholder="new ledger name"
                maxLength={100}
                value={ledgerName}
                onChange={(e) => setLedgerName(e.target.value)}
              />
              <button type="submit" disabled={busy || !ledgerName.trim()}>
                Create ledger
              </button>
            </form>
          </section>

          <section className="ops-panel">
            <h3>Users</h3>
            {data.users.length === 0 && <p className="tagline">No users yet.</p>}
            <ul className="event-list">
              {data.users.map((u) => (
                <li key={u.id} className="journal-user">
                  <span>
                    <strong>{u.name}</strong> — {ledgerLabel(u.ledger_id)}{" "}
                    <span className={`badge badge-${u.active ? "good" : "neutral"}`}>{u.active ? "active" : "deactivated"}</span>
                  </span>
                  {u.active && (
                    <span className="control-actions">
                      <button type="button" disabled={busy || tokenPending} onClick={() => regenerate(u)}>
                        Regenerate token
                      </button>{" "}
                      <button type="button" disabled={busy} onClick={() => deactivate(u)}>
                        Deactivate
                      </button>
                    </span>
                  )}
                </li>
              ))}
            </ul>
            <form
              className="form-row"
              onSubmit={(e) => {
                e.preventDefault();
                createUser();
              }}
            >
              <input
                aria-label="New user name"
                placeholder="new user name"
                maxLength={100}
                value={userName}
                onChange={(e) => setUserName(e.target.value)}
              />
              <select aria-label="Ledger" value={ledgerId} onChange={(e) => setLedgerId(e.target.value)}>
                <option value="">ledger…</option>
                {data.ledgers.map((l) => (
                  <option key={l.id} value={l.id}>
                    {ledgerLabel(l.id)}
                  </option>
                ))}
              </select>
              <button type="submit" disabled={busy || tokenPending || !userName.trim() || !ledgerId}>
                Create user
              </button>
            </form>
            <p className="tagline">Ledger 1 holds the owner&apos;s data; the Journal backend normally refuses new tokens for it.</p>
          </section>
        </>
      )}
    </main>
  );
}
