import { isIP } from "node:net";
import type { IncomingHttpHeaders } from "node:http";
import type { Pool } from "pg";

export function requestPeer(
  remote: string,
  encrypted: boolean,
  headers: IncomingHttpHeaders,
  trusted: string[],
) {
  const peer = remote.replace(/^::ffff:/, "");
  const proxy = trusted.includes(peer);
  const ip = proxy ? headers["cf-connecting-ip"] : undefined;
  const forwarded = proxy ? headers["x-forwarded-proto"] : undefined;
  return {
    ip: typeof ip === "string" && isIP(ip) ? ip : peer,
    protocol:
      forwarded === undefined
        ? encrypted
          ? "https:"
          : "http:"
        : forwarded === "https"
          ? "https:"
          : forwarded === "http"
            ? "http:"
            : null,
  };
}

export function allowedOrigin(
  method: string,
  headers: IncomingHttpHeaders,
  origin: string,
) {
  if (headers.origin !== undefined) return headers.origin === origin;
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) return true;
  if (!headers.referer || !/^https?:\/\//i.test(headers.referer)) return false;
  try {
    return new URL(headers.referer).origin === origin;
  } catch {
    return false;
  }
}

export async function ready(db: Pool, stopping: () => boolean) {
  if (stopping()) return false;
  try {
    const client = await db.connect();
    let discard = true;
    try {
      const probe = { text: "SELECT 1", query_timeout: 2000 };
      await client.query(probe);
      discard = false;
      return !stopping();
    } finally {
      client.release(discard);
    }
  } catch {
    return false;
  }
}
