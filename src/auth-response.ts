import type { ServerResponse } from "node:http";

// OAuth and WebAuthn need the original response body and every separate cookie.
export async function sendAuthResponse(
  res: ServerResponse,
  response: Response,
) {
  res.statusCode = response.status;
  for (const cookie of response.headers.getSetCookie())
    res.appendHeader("Set-Cookie", cookie);
  for (const name of ["content-type", "location", "retry-after"]) {
    const value = response.headers.get(name);
    if (value) res.setHeader(name, value);
  }
  const body = Buffer.from(await response.arrayBuffer());
  if (![204, 304].includes(response.status))
    res.setHeader("Content-Length", body.length);
  res.end(body);
}
