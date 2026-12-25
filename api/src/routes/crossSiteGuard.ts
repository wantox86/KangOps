import type { FastifyReply, FastifyRequest } from "fastify";

// Cross-site request guard. Requiring application/json makes any cross-origin browser request
// "non-simple", so it needs a CORS preflight, which this API never approves. The Origin check is
// the second layer: browsers always send it on cross-origin POSTs. Non-browser clients (curl)
// send no Origin and are allowed, the same as every other LAN client.
export async function rejectCrossSite(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> {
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
