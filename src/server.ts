import { env } from "./config/env.ts";
import { allowedOrigin, requestPeer, ready } from "./http-policy.ts";
import {
  createServer as createHttpServer,
  type RequestListener,
} from "node:http";
import { createSceneReports } from "./scene-reports.ts";
import {
  reportFailure,
  requestTrace,
  httpRecorder,
  type RequestTrace,
} from "./telemetry.ts";
import { storyboardHttp } from "./storyboard-http.ts";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:https";
import { sendAuthResponse } from "./auth-response.ts";
import { createAuth, startLimitCleanup } from "./auth.ts";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { z } from "zod";
import { service } from "./service.ts";
import OpenAI from "openai";
import { Failure, openAI, type Generator } from "./model.ts";
import example from "../examples/storyboard.json" with { type: "json" };

import contract from "../release/contract.json" with { type: "json" };
import type { IncomingMessage, ServerResponse } from "node:http";

const { database, authSecret, audit, origin, port, host, tls } = env;
const protocol = new URL(origin).protocol;
const db = new Pool(database);
db.on("error", (error) => reportFailure(error, "DB_POOL_ERROR"));
const { limits } = contract;

const demo: Generator = async ({ script, target }, signal) => {
  await delay(550, undefined, { signal });
  if (target) {
    const angle = target.imagePrompt.startsWith("Крупный план. ")
      ? "Общий план. "
      : "Крупный план. ";
    return {
      description: target.description,
      durationSec: target.durationSec,
      imagePrompt: Array.from(
        angle + target.imagePrompt.replace(/^(Крупный|Общий) план\. /, ""),
      )
        .slice(0, limits.imagePrompt[1])
        .join(""),
    };
  }
  if (script === example.script)
    return { scenes: example.scenes.map(({ id, ...s }) => s) };
  const parts = script
    .split(/\n+|(?<=[.!?])\s+/u)
    .map((s) => s.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  const width = Math.ceil(parts.length / 10);
  for (let i = 0; i < parts.length; i += width) {
    const chars = Array.from(parts.slice(i, i + width).join(" "));
    for (let j = 0; j < chars.length; j += limits.description[1]) {
      const piece = chars
        .slice(j, j + limits.description[1])
        .join("")
        .trim();
      if (piece) chunks.push(piece);
    }
  }
  return {
    scenes: chunks.map((description, i) => ({
      description,
      durationSec: Math.min(
        limits.durationSec[1],
        Math.max(2, Math.ceil(description.split(/\s+/).length / 2.5)),
      ),
      imagePrompt:
        ["Общий план", "Средний план", "Крупный план"][i % 3] +
        ". " +
        description,
    })),
  };
};
// An API key alone must never activate network requests.
const live = process.env.STORYBOARD_FREE_TEST_CONFIRMED === "yes";
function configuredGenerator() {
  const config = z
    .object({
      OPENAI_API_KEY: z.string().trim().min(1),
      OPENAI_STORYBOARD_MODEL: z
        .string()
        .regex(/^gpt-[a-z0-9.-]*-[0-9]{4}-[0-9]{2}-[0-9]{2}$/),
      STORYBOARD_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive(),
      STORYBOARD_GENERATE_TIMEOUT_MS: z.coerce
        .number()
        .int()
        .positive()
        .max(90000),
      STORYBOARD_REGENERATE_TIMEOUT_MS: z.coerce
        .number()
        .int()
        .positive()
        .max(90000),
    })
    .safeParse(process.env);
  if (!config.success)
    throw new Error("Проверьте настройки тестового доступа OpenAI");
  const env = config.data;
  return openAI(
    new OpenAI({ apiKey: env.OPENAI_API_KEY, logLevel: "off", maxRetries: 0 }),
    {
      model: env.OPENAI_STORYBOARD_MODEL,
      generateMs: env.STORYBOARD_GENERATE_TIMEOUT_MS,
      regenerateMs: env.STORYBOARD_REGENERATE_TIMEOUT_MS,
      maxTokens: env.STORYBOARD_MAX_OUTPUT_TOKENS,
    },
  );
}
const generator = live ? configuredGenerator() : demo;
let activeGenerations = 0;
let isShuttingDown = false;
const generate: Generator = async (...args) => {
  if (isShuttingDown) throw new Failure(503, "SHUTTING_DOWN");
  if (!live) return generator(...args);
  activeGenerations++;
  try {
    return await generator(...args);
  } finally {
    activeGenerations--;
  }
};
generate.requestedModel = generator.requestedModel;
const handle = service(db, generate, live ? "ai" : "demo", audit);
const requestTimeout = z.coerce
  .number()
  .int()
  .positive()
  .default(90000)
  .parse(process.env.STORYBOARD_REQUEST_TIMEOUT_MS);
const { smtp } = env;
const reportAddress = z
  .email()
  .safeParse(process.env.STORYBOARD_REPORTS_EMAIL).data;
const reports = createSceneReports(
  db,
  process.env,
  smtp && reportAddress
    ? async ({ reportId, operationId, sceneId, reason }) => {
        const result = await smtp.sendMail({
          from: process.env.MAIL_FROM,
          to: reportAddress,
          subject: "Кадр · обращение " + reportId,
          text: JSON.stringify({ operationId, sceneId, reason }),
        });
        return result.accepted.some(
          (address) => String(address) === reportAddress,
        );
      }
    : undefined,
);
const identity = createAuth(
  db,
  origin,
  authSecret,
  smtp
    ? async (to, link) => {
        await smtp.sendMail({
          from: process.env.MAIL_FROM,
          to,
          subject: "Кадр · восстановление доступа",
          text: "Задать новый пароль в течение 15 минут: " + link,
        });
      }
    : undefined,
);
const assets = new Map([
  ["/app.js", ["text/javascript", readFileSync("dist/app.js")] as const],
  ["/app.css", ["text/css", readFileSync("dist/app.css")] as const],
  [
    "/",
    [
      "text/html; charset=utf-8",
      Buffer.from(
        '<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Кадр · Раскадровка</title><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script></html>',
      ),
    ] as const,
  ],
]);
const http = httpRecorder(db);
const stopCleanup = startLimitCleanup(db, http.flush);
const active = new Set<Promise<void>>();
const listener: RequestListener = (req, res) => {
  const trace = requestTrace();
  res.setHeader("X-Request-Id", trace.requestId);
  http.watch(res, req.method ?? "", trace);
  const task = serve(req, res, trace);
  active.add(task);
  task
    .catch((error) => {
      reportFailure(error, "RESPONSE_ERROR", trace.requestId);
      res.destroy();
    })
    .finally(() => active.delete(task));
};
const server = tls ? createServer(tls, listener) : createHttpServer(listener);
server.listen(port, host, () => console.log("SERVER_READY"));

async function serve(
  req: IncomingMessage,
  res: ServerResponse,
  trace: RequestTrace,
) {
  const { requestId } = trace;
  const deadline = performance.now() + requestTimeout;
  const controller = new AbortController();
  // IncomingMessage closes on normal body completion too. Watch the response instead.
  res.once("close", () => {
    if (!res.writableFinished) controller.abort();
  });
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
  );
  const send = (status: number, data: unknown) => {
    if (res.destroyed) return;
    const payload = Buffer.from(JSON.stringify(data));
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": payload.length,
    });
    res.end(payload);
  };
  try {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", origin);
    } catch {
      throw new Failure(400, "INVALID_URL");
    }
    const path = url.pathname;
    if (req.method === "GET" && path === "/healthz")
      return send(200, { ok: true });
    if (req.method === "GET" && path === "/readyz") {
      const ok = await ready(db, () => isShuttingDown);
      return send(ok ? 200 : 503, { ok });
    }
    if (isShuttingDown) return send(503, { error: "SHUTTING_DOWN" });
    const peer = requestPeer(
      req.socket.remoteAddress ?? "unknown",
      "encrypted" in req.socket && req.socket.encrypted === true,
      req.headers,
      env.TRUSTED_PROXY_IPS,
    );
    if (
      url.origin !== origin ||
      req.headers.host !== url.host ||
      peer.protocol !== protocol ||
      !allowedOrigin(req.method ?? "", req.headers, origin)
    )
      throw new Failure(403, "FORBIDDEN");
    const reportRoute = path.match(
      /^\/projects\/([\w-]+)\/storyboard\/reports$/,
    );
    if (reportRoute && !reports.enabled)
      return send(404, { error: "NOT_FOUND" });
    res.setHeader("Referrer-Policy", "no-referrer");
    if (path === "/mode" && req.method === "GET")
      return send(200, { live, reportsEnabled: reports.enabled });
    const asset = assets.get(path);
    if (asset && (req.method === "GET" || req.method === "HEAD")) {
      res.setHeader("Content-Type", asset[0]);
      res.setHeader("Content-Length", asset[1].length);
      res.end(asset[1]);
      return;
    }
    const headers = new Headers({ cookie: req.headers.cookie ?? "" });
    const authRoute =
      path.startsWith("/auth/") ||
      path.startsWith("/api/auth/") ||
      [
        "/register",
        "/login",
        "/reset-password",
        "/reset-password/confirm",
      ].includes(path);
    let raw: string | undefined;
    let body: unknown;
    const hasBody =
      Number(req.headers["content-length"]) > 0 ||
      req.headers["transfer-encoding"] !== undefined;
    if (authRoute) {
      for (const name of ["origin", "referer", "content-type"] as const) {
        const value = req.headers[name];
        if (value !== undefined) headers.set(name, value);
      }
    }
    if (hasBody) {
      if (req.method === "GET" || req.method === "HEAD")
        throw new Failure(400, "UNEXPECTED_BODY");
      const mime = req.headers["content-type"]
        ?.split(";", 1)[0]
        .trim()
        .toLowerCase();
      if (mime !== "application/json") throw new Failure(415, "CONTENT_TYPE");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 256000) throw new Failure(413, "TOO_LARGE");
        chunks.push(chunk);
      }
      raw = Buffer.concat(chunks).toString();
      if (!authRoute && raw.length > 0) body = JSON.parse(raw);
    }
    if (authRoute) {
      const response = await identity.route(
        new Request(url, {
          headers,
          body: raw,
          method: req.method,
        }),
        peer.ip,
      );
      if (response.status >= 500) {
        reportFailure(null, "AUTH_SERVER_ERROR", requestId);
        return send(response.status, { error: "SERVER_ERROR", requestId });
      }
      await sendAuthResponse(res, response);
      return;
    }
    const { user } = await identity.session(headers);
    const owner = user.id;
    if (reportRoute) {
      if (req.method !== "POST") throw new Failure(405, "METHOD");
      const receipt = await reports.submit(owner, reportRoute[1], body);
      return send(receipt.status === "accepted" ? 200 : 202, receipt);
    }
    if (path === "/projects") {
      if (req.method === "GET")
        return send(
          200,
          (
            await db.query(
              "SELECT id,title FROM projects WHERE owner_id=$1 ORDER BY created_at",
              [owner],
            )
          ).rows,
        );
      if (req.method === "POST") {
        const { title } = z
          .strictObject({ title: z.string().trim().min(1).max(100) })
          .parse(body);
        const id = randomUUID();
        await db.query(
          "INSERT INTO projects(id,title,owner_id) VALUES ($1,$2,$3)",
          [id, title, owner],
        );
        return send(201, { id, title });
      }
    }
    const key = req.headers["idempotency-key"];
    const response = await storyboardHttp(
      handle,
      owner,
      req.method ?? "",
      url,
      body,
      typeof key === "string" ? key : undefined,
      controller.signal,
      deadline,
      trace,
    );
    if (res.destroyed) return;
    const payload = Buffer.from(await response.arrayBuffer());
    response.headers.forEach((value, name) => res.setHeader(name, value));
    res.writeHead(response.status, { "Content-Length": payload.length });
    res.end(payload);
  } catch (error) {
    if (
      controller.signal.aborted &&
      error instanceof Error &&
      error.name === "AbortError"
    )
      return;
    if (error instanceof Failure)
      return send(error.status, { error: error.message });
    if (error instanceof z.ZodError || error instanceof SyntaxError)
      return send(422, { error: "INVALID_INPUT" });
    reportFailure(error, "SERVER_ERROR", requestId);
    send(500, { error: "SERVER_ERROR", requestId });
  }
}

async function shutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  stopCleanup();
  let ending: Promise<void> | undefined;
  const endPool = () => (ending ??= db.end());
  const deadline = setTimeout(() => {
    console.warn("SHUTDOWN_TIMEOUT", { activeGenerations });
    server.closeAllConnections();
    smtp?.close();
    void endPool().catch(() => {});
    process.exit(0);
  }, 15000);
  try {
    const closed = new Promise<void>((resolve) =>
      server.close(() => resolve()),
    );
    await closed;
    // Includes generators still completing after a client disconnect.
    await Promise.allSettled(active);
    smtp?.close();
    await endPool();
    http.flush();
    clearTimeout(deadline);
    process.exit(0);
  } catch (error) {
    reportFailure(error, "SHUTDOWN_ERROR");
    process.exit(1);
  }
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
