// Local HTTP fixture for crash tests. The only permitted caller is the parent.
import { createServer } from "node:http";
import { Pool } from "pg";
import { service } from "../src/service.ts";
import { storyboardHttp } from "../src/storyboard-http.ts";
import { sdkTransport, deferredReply, output } from "./sdk-transport.ts";

const [owner] = process.argv.slice(2);
const gate = deferredReply();
const sdk = sdkTransport((signal) => {
  process.send!({ attempt: sdk.count() });
  return gate.reply(signal);
}, 90000);
const db = new Pool();
const handle = service(db, sdk.generate, "ai");
const server = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = chunks.length
      ? JSON.parse(Buffer.concat(chunks).toString())
      : undefined;
    const response = await storyboardHttp(
      handle,
      owner,
      req.method!,
      new URL(req.url!, "http://localhost"),
      data,
      req.headers["idempotency-key"] as string,
      new AbortController().signal,
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    res.writeHead(500);
    res.end();
  }
});
process.on("message", (message) =>
  gate.release(output(JSON.stringify(message))),
);
process.on("disconnect", () => process.exit(0));
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address === "object")
    process.send!({ port: address.port });
});
