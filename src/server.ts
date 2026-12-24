import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:https";
import { sendAuthResponse } from "./auth-response.ts";
import { createAuth, startLimitCleanup } from "./auth.ts";
import nodemailer from "nodemailer";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { z } from "zod";
import { service } from "./service.ts";
import OpenAI from "openai";
import { Failure, openAI, type Generator } from "./model.ts";
import example from "../examples/storyboard.json" with { type: "json" };

import contract from "../release/contract.json" with { type: "json" };
import { resolve } from "node:path";

if (process.env.PGHOST !== resolve(".preview"))
  throw new Error("Запустите через npm start");
const db = new Pool();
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
  return openAI(new OpenAI({ apiKey: env.OPENAI_API_KEY }), {
    model: env.OPENAI_STORYBOARD_MODEL,
    generateMs: env.STORYBOARD_GENERATE_TIMEOUT_MS,
    regenerateMs: env.STORYBOARD_REGENERATE_TIMEOUT_MS,
    maxTokens: env.STORYBOARD_MAX_OUTPUT_TOKENS,
  });
}
const handle = service(db, live ? configuredGenerator() : demo);
const port = Number(process.env.PORT ?? 4173);
const origin = process.env.AUTH_ORIGIN ?? "https://localhost:" + port;
if (new URL(origin).origin !== origin || !origin.startsWith("https://"))
  throw new Error("Требуется HTTPS origin");
const smtp =
  process.env.SMTP_URL && process.env.MAIL_FROM
    ? nodemailer.createTransport(process.env.SMTP_URL)
    : null;
const identity = createAuth(
  db,
  origin,
  process.env.BETTER_AUTH_SECRET ??
    readFileSync(".preview/auth-secret", "utf8").trim(),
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
const stopCleanup = startLimitCleanup(db);
createServer(
  {
    key: readFileSync(".preview/localhost.key"),
    cert: readFileSync(".preview/localhost.crt"),
  },
  async (req, res) => {
    const controller = new AbortController();
    // IncomingMessage closes on normal body completion too. Watch the response instead.
    res.once("close", () => {
      if (!res.writableFinished) controller.abort();
    });
    res.setHeader("Cache-Control", "no-store");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
    );
    const send = (status: number, data: unknown) => {
      if (res.destroyed) return;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    try {
      const path = req.url ?? "";
      const apple =
        path.split("?")[0] === "/api/auth/callback/apple" &&
        req.headers.origin === "https://appleid.apple.com";
      if (
        req.headers.host !== new URL(origin).host ||
        (!apple &&
          ((req.headers.origin && req.headers.origin !== origin) ||
            (req.method !== "GET" && req.headers.origin !== origin)))
      )
        throw new Failure(403, "FORBIDDEN");
      res.setHeader("Referrer-Policy", "no-referrer");
      if (path === "/mode" && req.method === "GET") return send(200, { live });
      const asset = assets.get(path);
      if (asset && req.method === "GET") {
        res.setHeader("Content-Type", asset[0]);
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
      if (req.method !== "GET") {
        if (!apple && req.headers["content-type"] !== "application/json")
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
        if (!authRoute) body = JSON.parse(raw);
      }
      if (authRoute) {
        const response = await identity.route(
          new Request(origin + path, {
            headers,
            body: raw,
            method: req.method,
          }),
          req.socket.remoteAddress ?? "unknown",
        );
        await sendAuthResponse(res, response);
        return;
      }
      const { user } = await identity.session(headers);
      const owner = user.id;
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
      const route = path.match(
        /^\/projects\/([\w-]+)\/storyboard(?:\/(generate|scenes\/([\w-]+)\/regenerate))?$/,
      );
      if (!route) throw new Failure(404, "NOT_FOUND");
      const [, project, suffix, target] = route;
      const action = suffix
        ? req.method === "POST"
          ? target
            ? "regenerate"
            : "generate"
          : null
        : req.method === "GET"
          ? "read"
          : req.method === "PUT"
            ? "save"
            : null;
      if (!action) throw new Failure(405, "METHOD");
      const allowed = await db.query(
        "SELECT 1 FROM projects WHERE id=$1 AND owner_id=$2",
        [project, owner],
      );
      if (!allowed.rowCount) throw new Failure(404, "NOT_FOUND");
      const key = req.headers["idempotency-key"];
      send(
        200,
        await handle(
          project,
          action,
          body,
          typeof key === "string" ? key : undefined,
          target,
          controller.signal,
        ),
      );
    } catch (error) {
      if (error instanceof Failure)
        return send(error.status, { error: error.message });
      if (error instanceof z.ZodError || error instanceof SyntaxError)
        return send(422, { error: "INVALID_INPUT" });
      send(500, { error: "SERVER_ERROR" });
    }
  },
)
  .once("close", stopCleanup)
  .listen(port, "127.0.0.1", () => console.log(origin));
