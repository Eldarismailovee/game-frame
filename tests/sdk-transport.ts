import OpenAI from "openai";
import { openAI } from "../src/model.ts";

// Test-only transport. Never delegates to fetch, including on unexpected requests.
export function sdkTransport(
  reply: (signal: AbortSignal) => Promise<Response> | Response,
  timeout = 5000,
) {
  let attempts = 0;
  let notify!: () => void;
  const accepted = new Promise<void>((resolve) => {
    notify = resolve;
  });
  const client = new OpenAI({
    apiKey: "test-only",
    baseURL: "https://sdk.invalid/v1",
    logLevel: "off",
    fetch: async (url, init) => {
      attempts++;
      if (
        String(url) !== "https://sdk.invalid/v1/responses" ||
        init?.method !== "POST" ||
        !init.signal
      )
        throw new Error("Unexpected SDK request");
      notify();
      return reply(init.signal);
    },
  });
  return {
    accepted,
    count: () => attempts,
    generate: openAI(client, {
      model: "test",
      generateMs: timeout,
      regenerateMs: timeout,
      maxTokens: 1000,
    }),
  };
}

export function output(text: string) {
  return Response.json({
    object: "response",
    status: "completed",
    output: [{ type: "message", content: [{ type: "output_text", text }] }],
  });
}

export function deferredReply() {
  let release!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const reply = (signal: AbortSignal) =>
    new Promise<Response>((resolve, reject) => {
      signal.throwIfAborted();
      signal.addEventListener(
        "abort",
        () => reject(new DOMException("aborted", "AbortError")),
        { once: true },
      );
      response.then(resolve);
    });
  return { release, reply };
}
