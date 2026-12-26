import { z } from "zod";

// All env vars validated at boot -- fail fast with a clear message instead of a confusing
// runtime error later (e.g. a missing DB path surfacing as an obscure SQLite error).
const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3001),
  HOST: z.string().default("0.0.0.0"),
  // Persistent SQLite file path -- mounted as a volume in Compose. Defaults to a repo-local
  // path for `npm run dev`, overridden in docker-compose.yml to point at the named volume.
  DATABASE_PATH: z.string().default("./data/kangops.sqlite"),
  // Extra hostnames accepted in the Host header, comma-separated (DNS rebinding guard).
  KANGOPS_ALLOWED_HOSTS: z.string().default(""),
  // SQLite commit durability. NORMAL is right for a local SSD; FULL fsyncs the WAL on every
  // commit and is the safe choice when the DB file sits on removable/USB storage or a VM disk
  // image that can lose an in-flight page on an unclean shutdown. Deploy-time policy, not a
  // per-request concern, so it lives here with the other boot-time settings.
  SQLITE_SYNCHRONOUS: z.enum(["off", "normal", "full", "extra"]).default("normal"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),

  // Milestone 2: which Docker read adapter to use. "fixture" replays recorded sample data (no
  // daemon needed -- local dev without Docker, and CI's api/web unit-test jobs which don't have
  // a socket-proxy running). "socket" talks to a real Docker API endpoint over DOCKER_HOST,
  // which in Compose points at the read-only docker-socket-proxy sidecar, never the raw socket.
  DOCKER_MODE: z.enum(["fixture", "socket"]).default("fixture"),
  DOCKER_HOST: z.string().default("tcp://docker-socket-proxy:2375"),

  // Milestone 8: container control (start/stop/restart) is opt-in at deploy time, off by
  // default -- per the spec's "separately enabled" control-action principle. When true, talks
  // to a second, write-scoped docker-socket-proxy sidecar (never the read one) over
  // DOCKER_CONTROL_HOST. Only meaningful when DOCKER_MODE is "socket" -- fixture mode has
  // nothing real to control, so the control routes report unavailable regardless of this flag.
  CONTAINER_CONTROL_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  DOCKER_CONTROL_HOST: z.string().default("tcp://docker-socket-proxy-control:2375"),

  // Monthly Journal admin API (user management page). Both must be set, otherwise the feature
  // reports "not configured" -- never a boot failure, the rest of KangOps does not depend on it.
  // ADMIN_API_KEY is a secret: it stays server-side and is never logged.
  JOURNAL_ADMIN_URL: z.string().trim().default(""),
  ADMIN_API_KEY: z.string().trim().default(""),

  // Collection loop tuning -- bounded so a hung/slow Docker API call can never wedge the loop
  // forever. Defaults land inside the UX spec's "modest default interval (15-30s)".
  COLLECTOR_INTERVAL_MS: z.coerce.number().int().positive().default(20_000),
  COLLECTOR_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  COLLECTOR_RETRIES: z.coerce.number().int().min(0).default(2),
});

export type AppConfig = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}
