import { isIPv4, isIPv6 } from "node:net";
import type { FastifyInstance } from "fastify";

// DNS rebinding guard. KangOps has no login, and a page on evil.example whose DNS is re-pointed
// at the LAN IP is "same-origin" to the browser: its Origin and Host match and it can read GET
// responses. What it cannot do is change the Host header, which still carries the attacker's
// domain. So every request must name this server by IP literal, "localhost", or a hostname the
// owner listed in KANGOPS_ALLOWED_HOSTS.

export function parseAllowedHosts(value: string): string[] {
  return value
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter((host) => host !== "");
}

export function isAllowedHost(header: string | undefined, extraHosts: ReadonlySet<string>): boolean {
  if (header === undefined) return false;
  const bracketed = /^\[([^\]]*)\](?::\d{1,5})?$/.exec(header);
  if (bracketed) return isIPv6(bracketed[1] ?? "");
  const name = /^([^:[\]]+)(?::\d{1,5})?$/.exec(header)?.[1]?.toLowerCase();
  if (name === undefined) return false;
  return isIPv4(name) || name === "localhost" || extraHosts.has(name);
}

// Root-level onRequest hook: runs for every route (GET included) and for unknown paths, before
// any body is read.
export function registerHostGuard(app: FastifyInstance, allowedHosts: readonly string[]): void {
  const extraHosts = new Set(allowedHosts.map((host) => host.toLowerCase()));
  app.addHook("onRequest", async (request, reply) => {
    if (!isAllowedHost(request.headers.host, extraHosts)) {
      return reply.code(403).send({
        error: "host_not_allowed",
        message: "Host header is not allowed. Use the IP address, or add the hostname to KANGOPS_ALLOWED_HOSTS.",
      });
    }
  });
}
