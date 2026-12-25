// Runs only in a forked browser fixture. Never create a network mail transport.
import { mock } from "node:test";
import nodemailer from "nodemailer";
import { createServer } from "node:net";
import { once } from "node:events";
import { resolve } from "node:path";

const socket = createServer();
socket.listen(0, "127.0.0.1");
await once(socket, "listening");
const address = socket.address();
if (!address || typeof address === "string") throw new Error("TEST_PORT");
await new Promise<void>((resolve) => socket.close(() => resolve()));

const origin = "https://localhost:" + address.port;
const recipient = "test@example.invalid";
const mode = process.argv[2];
Object.assign(process.env, {
  PORT: String(address.port),
  LISTEN_HOST: "127.0.0.1",
  AUTH_ORIGIN: origin,
  PGHOST: resolve(".preview"),
  PGDATABASE: "postgres",
  STORYBOARD_FREE_TEST_CONFIRMED: "no",
  STORYBOARD_REPORTS_ENABLED: mode === "off" ? "false" : "true",
  STORYBOARD_REPORTS_RECIPIENT: mode === "missing" ? "" : "review-test",
  STORYBOARD_REPORTS_CHANNEL: "smtp",
  STORYBOARD_REPORTS_EMAIL: recipient,
  SMTP_URL: "smtp://127.0.0.1:1",
  MAIL_FROM: "test@example.invalid",
});
const isolation = process.argv[3] === "isolation";
const counts = { sdk: 0, mail: 0 };
if (isolation) {
  // Only this disposable child runs the production SDK path. Never delegate fetch.
  Object.assign(process.env, {
    BETTER_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
    STORYBOARD_FREE_TEST_CONFIRMED: "yes",
    OPENAI_BASE_URL: "https://sdk.invalid/v1",
    OPENAI_API_KEY: "test-only",
    OPENAI_STORYBOARD_MODEL: "gpt-test-2026-01-01",
    STORYBOARD_MAX_OUTPUT_TOKENS: "1000",
    STORYBOARD_GENERATE_TIMEOUT_MS: "15000",
    STORYBOARD_REGENERATE_TIMEOUT_MS: "15000",
  });
  let release: (() => void) | undefined;
  process.on("message", (message) => {
    if (message === "release") release?.();
    if (message === "counts") process.send!({ counts });
  });
  globalThis.fetch = async (url, init) => {
    counts.sdk++;
    if (
      String(url) !== "https://sdk.invalid/v1/responses" ||
      init?.method !== "POST"
    )
      throw new Error("Unexpected SDK request");
    const { script, target } = JSON.parse(JSON.parse(String(init.body)).input);
    if (script.startsWith("hold-")) {
      await new Promise<void>((resolve) => {
        release = resolve;
        process.send!({ pending: true });
      });
    }
    const scene = { description: script, imagePrompt: script, durationSec: 5 };
    const result = target
      ? scene
      : { scenes: [scene, { ...scene, description: script + "-2" }] };
    return Response.json({
      object: "response",
      status: "completed",
      model: "test",
      usage: { input_tokens: 7, output_tokens: 3 },
      output: [
        {
          type: "message",
          content: [{ type: "output_text", text: JSON.stringify(result) }],
        },
      ],
    });
  };
}
mock.method(nodemailer, "createTransport", () => ({
  async sendMail(mail: { to: string; text: string }) {
    counts.mail++;
    if (isolation && mail.to !== recipient)
      process.send!({ reset: mail.text.slice(mail.text.indexOf("https://")) });
    if (!isolation) process.send!({ delivery: true });
    return { accepted: mail.to === recipient ? [recipient] : [] };
  },
  close() {},
}));
mock.method(console, "log", (message: unknown) => {
  if (message === "SERVER_READY") process.send!({ origin });
});
process.on("disconnect", () => process.exit(0));
await import("../src/server.ts");
