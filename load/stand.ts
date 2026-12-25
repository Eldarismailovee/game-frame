import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { Pool, type PoolClient } from "pg";
import { createAuth } from "../src/auth.ts";
import { service } from "../src/service.ts";
import { storyboardHttp } from "../src/storyboard-http.ts";
import { sdkTransport, output } from "../tests/sdk-transport.ts";
import { seed, isolated } from "./seed.ts";
import type { Board } from "../src/model.ts";

export class Brake {
  reason = "";
  waitingSince: number | null = null;
  window: { at: number; failed: boolean }[] = [];
  stop(reason: string) {
    if (!this.reason) {
      this.reason = reason;
      this.abort();
    }
  }
  abort = () => {};
  sample(waiting: number, now = performance.now()) {
    this.waitingSince = waiting ? (this.waitingSince ?? now) : null;
    if (this.waitingSince !== null && now - this.waitingSince > 30000)
      this.stop("pool_wait");
  }
  response(status: number, now = performance.now()) {
    this.window.push({ at: now, failed: status >= 500 });
    while (this.window[0].at < now - 30000) this.window.shift();
    if (
      now >= this.start + 30000 &&
      this.window.filter((e) => e.failed).length * 20 >= this.window.length
    )
      this.stop("5xx_window");
  }
  start = performance.now();
}

type Trace = { key: string; fault: string; leases: number };
export async function stand(vus: number) {
  isolated();
  // Keep per-request telemetry out of the aggregate-only output.
  const error = console.error;
  console.error = (line: unknown) => {
    if (typeof line !== "string" || !line.startsWith('{"event":"GENERATION"'))
      error("S6 diagnostic");
  };
  const db = new Pool({ max: 10 });
  const scope = new AsyncLocalStorage<Trace>();
  const leases = new Map<PoolClient, Trace>();
  db.on("acquire", (client) => {
    const trace = scope.getStore();
    if (trace) {
      trace.leases++;
      leases.set(client, trace);
    }
  });
  db.on("release", (_, client) => {
    const trace = leases.get(client);
    if (trace) trace.leases--;
    leases.delete(client);
  });
  const seen = new Set<string>();
  const saved = new Map<string, Board>();
  let brake = new Brake(),
    delay = 0,
    active = 0,
    maxActive = 0,
    external = 0,
    duplicates = 0;
  // The only SDK transport is PR C's in-memory response fixture.
  const sdk = sdkTransport(async (signal) => {
    const trace = scope.getStore();
    if (!trace) throw Error("missing test context");
    if (seen.has(trace.key)) {
      duplicates++;
      brake.stop("duplicate_sdk");
    }
    seen.add(trace.key);
    if (trace.leases) brake.stop("connection_held_during_sdk");
    active++;
    maxActive = Math.max(active, maxActive);
    try {
      if (trace.fault === "rate")
        return Response.json(
          { error: { message: "limit" } },
          { status: 429, headers: { "Retry-After": "1" } },
        );
      if (delay || trace.fault === "timeout")
        await wait(trace.fault === "timeout" ? 15000 : delay, undefined, {
          signal,
        });
      return output(
        JSON.stringify({
          description: "replacement",
          durationSec: 5,
          imagePrompt: trace.key.split(":")[0],
        }),
      );
    } finally {
      active--;
    }
  }, 10000);
  const handle = service(db, sdk.generate, "ai");
  let auth: ReturnType<typeof createAuth>;
  const server = createServer(
    {
      key: readFileSync(".preview/local.key"),
      cert: readFileSync(".preview/local.crt"),
    },
    async (req, res) => {
      try {
        if (req.url === "/mode") {
          res.end(
            JSON.stringify({
              live: process.env.STORYBOARD_FREE_TEST_CONFIRMED !== "no",
            }),
          );
          return;
        }
        if (req.headers.origin !== origin) throw Error();
        const { user } = await auth.session(
          new Headers({ cookie: req.headers.cookie ?? "" }),
        );
        const url = new URL(req.url!, origin);
        const pieces = [];
        for await (const chunk of req) pieces.push(chunk);
        const data = pieces.length
          ? JSON.parse(Buffer.concat(pieces).toString())
          : undefined;
        const key = String(req.headers["idempotency-key"] ?? "");
        const fault = String(req.headers["x-fixture"] ?? "");
        const project = url.pathname.split("/")[2];
        const trace = { key: project + ":" + key, fault, leases: 0 };
        const response = await scope.run(trace, () =>
          storyboardHttp(
            handle,
            user.id,
            req.method!,
            url,
            data,
            key,
            new AbortController().signal,
            fault === "timeout" ? performance.now() + 400 : Infinity,
          ),
        );
        const body = Buffer.from(await response.arrayBuffer());
        if (response.ok && req.method === "PUT") {
          const result = JSON.parse(body.toString());
          saved.set(project, {
            script: result.script,
            scenes: result.scenes,
            revision: result.revision,
          });
        }
        if (fault === "lost" && response.ok) {
          res.destroy();
          return;
        }
        if (fault !== "timeout") brake.response(response.status);
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(body);
      } catch {
        brake.response(500);
        res.writeHead(500);
        res.end();
      }
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string" || address.port === 4173)
    throw Error("listen failed");
  const origin = "https://127.0.0.1:" + address.port;
  auth = createAuth(db, origin, randomUUID() + randomUUID(), undefined, {
    env: {},
  });
  const localFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    if (new URL(url instanceof Request ? url.url : url).origin !== origin) {
      external++;
      brake.stop("external_request");
      throw Error("external request blocked");
    }
    return localFetch(url, init);
  };
  const close = async () => {
    server.close();
    server.closeAllConnections();
    await db.end();
    globalThis.fetch = localFetch;
    console.error = error;
  };
  try {
    // All data other than the HTTP fixture stays on the private Unix socket.
    const seedHandle: typeof handle = (...args) =>
      scope.run({ key: args[1] + ":" + args[4], leases: 0, fault: "" }, () =>
        handle(...args),
      );
    const clients = await seed(db, origin, auth, seedHandle, vus);
    if (sdk.count() !== 2 * vus || brake.reason) throw Error("seed isolation");
    async function reconcile() {
      for (const u of clients)
        for (const p of u.projects) {
          const {
            rows: [row],
          } = await db.query(
            "SELECT document,revision FROM storyboards WHERE project_id=$1",
            [p.id],
          );
          const expected = saved.get(p.id) ?? p.board;
          if (row.document.script !== p.board.script)
            brake.stop("foreign_data");
          if (
            row.revision !== expected.revision ||
            !isDeepStrictEqual(row.document.scenes, expected.scenes)
          )
            brake.stop("lost_edit");
          p.board = { ...row.document, revision: row.revision };
        }
    }
    return {
      db,
      clients,
      port: address.port,
      reconcile,
      close,
      begin(stop: Brake, ms: number) {
        brake = stop;
        delay = ms;
        maxActive = 0;
      },
      stats: () => ({
        sdk: sdk.count(),
        duplicates,
        external,
        active,
        maxActive,
      }),
    };
  } catch (e) {
    await close();
    throw e;
  }
}
