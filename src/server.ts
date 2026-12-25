import { createSceneReports } from "./scene-reports.ts";
import {
  auditSigner,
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
import nodemailer from "nodemailer";
import { readFileSync } from "node:fs";
import { createHmac, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { z } from "zod";
import { service } from "./service.ts";
import OpenAI from "openai";
import { Failure, openAI, type Generator } from "./model.ts";
import example from "../examples/storyboard.json" with { type: "json" };

import contract from "../release/contract.json" with { type: "json" };
import type { IncomingMessage, ServerResponse } from "node:http";

function isAllowedOrigin(req: IncomingMessage, origin: string, apple: boolean) {
  if (apple || req.headers.origin === origin) return true;
  return (
    req.headers.origin === undefined &&
    ["GET", "HEAD"].includes(req.method ?? "")
  );
}

const db = new Pool();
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
const authSecret =
  process.env.BETTER_AUTH_SECRET ??
  readFileSync(
    process.env.AUTH_SECRET_PATH ?? ".preview/auth-secret",
    "utf8",
  ).trim();
const auditKey = process.env.STORYBOARD_AUDIT_KEY;
const auditVersion = process.env.STORYBOARD_AUDIT_KEY_VERSION;
if ((auditKey === undefined) !== (auditVersion === undefined))
  throw new Error("INVALID_AUDIT_CONFIG");
// Local preview derives a dedicated key. Deployments can rotate it independently.
const audit = auditSigner(
  auditKey ??
    createHmac("sha256", authSecret)
      .update("storyboard/audit/local-v1")
      .digest("hex"),
  auditVersion ?? "local-v1",
);
const handle = service(
  db,
  live ? configuredGenerator() : demo,
  live ? "ai" : "demo",
  audit,
);
const requestTimeout = z.coerce
  .number()
  .int()
  .positive()
  .default(90000)
  .parse(process.env.STORYBOARD_REQUEST_TIMEOUT_MS);
const port = Number(process.env.PORT ?? 4173);
const origin = process.env.AUTH_ORIGIN ?? "https://localhost:" + port;
if (new URL(origin).origin !== origin || !origin.startsWith("https://"))
  throw new Error("Требуется HTTPS origin");
const smtp =
  process.env.SMTP_URL && process.env.MAIL_FROM
    ? nodemailer.createTransport(process.env.SMTP_URL)
    : null;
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
const server = createServer(
  {
    key: readFileSync(process.env.TLS_KEY_PATH ?? ".preview/localhost.key"),
    cert: readFileSync(process.env.TLS_CERT_PATH ?? ".preview/localhost.crt"),
  },
  (req, res) => {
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
  },
).listen(port, process.env.LISTEN_HOST ?? "127.0.0.1", () =>
  console.log("SERVER_READY"),
);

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
    const reportRoute = path.match(
      /^\/projects\/([\w-]+)\/storyboard\/reports$/,
    );
    if (reportRoute && !reports.enabled)
      return send(404, { error: "NOT_FOUND" });
    const apple =
      req.method === "POST" &&
      path === "/api/auth/callback/apple" &&
      req.headers.origin === "https://appleid.apple.com";
    if (
      url.origin !== origin ||
      req.headers.host !== url.host ||
      !isAllowedOrigin(req, origin, apple)
    )
      throw new Failure(403, "FORBIDDEN");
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
    if (req.headers.origin) headers.set("origin", req.headers.origin);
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
    if (hasBody) {
      if (req.method === "GET" || req.method === "HEAD")
        throw new Failure(400, "UNEXPECTED_BODY");
      const mime = req.headers["content-type"]
        ?.split(";", 1)[0]
        .trim()
        .toLowerCase();
      if (!apple && mime !== "application/json")
        throw new Failure(415, "CONTENT_TYPE");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 256000) throw new Failure(413, "TOO_LARGE");
        chunks.push(chunk);
      }
      raw = Buffer.concat(chunks).toString();
      headers.set(
        "content-type",
        req.headers["content-type"] ?? "application/json",
      );
      if (!authRoute && raw.length > 0) body = JSON.parse(raw);
    }
    if (authRoute) {
      const response = await identity.route(
        new Request(url, {
          headers,
          body: raw,
          method: req.method,
        }),
        req.socket.remoteAddress ?? "unknown",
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

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  stopCleanup();
  server.close(async () => {
    try {
      // Disconnected clients can still have cancellation cleanup in progress.
      await Promise.allSettled(active);
      smtp?.close();
      await db.end();
      http.flush();
    } catch (error) {
      reportFailure(error, "SHUTDOWN_ERROR");
      process.exitCode = 1;
    }
  });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
