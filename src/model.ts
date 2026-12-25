import OpenAI from "openai";
import { z } from "zod";
import { scene, generation, storyboard } from "../release/storyboard.mts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { CallMetrics } from "./telemetry.ts";
import type bundleType from "../release/storyboard-v1.json";

const bytes = readFileSync(
  new URL("../release/storyboard-v1.json", import.meta.url),
);
const bundle: typeof bundleType = JSON.parse(bytes.toString("utf8"));
export const bundleInfo = Object.freeze({
  promptVersion: bundle.promptVersion,
  schemaVersion: bundle.schemaVersion,
  sha256: createHash("sha256").update(bytes).digest("hex"),
});

export type Board = z.infer<typeof storyboard>;
export type Card = Board["scenes"][number];
export type Input = {
  script: string;
  target?: Card;
  position?: number;
  neighbors?: string[];
};
export type Generator = ((
  input: Input,
  signal?: AbortSignal,
  deadline?: number,
  metrics?: CallMetrics,
) => Promise<unknown>) & { requestedModel?: string };

export class Failure extends Error {
  status: number;
  retryAfter?: string;
  constructor(status: number, code: string, retryAfter?: string) {
    super(code);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export function openAI(
  client: OpenAI,
  config: {
    model: string;
    generateMs: number;
    regenerateMs: number;
    maxTokens: number;
  },
): Generator {
  const generate: Generator = async (
    input,
    signal,
    deadline = Infinity,
    metrics,
  ) => {
    const timeout = Math.floor(
      Math.min(
        90000,
        deadline - performance.now(),
        input.target ? config.regenerateMs : config.generateMs,
      ),
    );
    if (timeout <= 0 || signal?.aborted) throw new Failure(504, "NOT_SENT");
    const timer = AbortSignal.timeout(timeout);
    const requestSignal = signal ? AbortSignal.any([signal, timer]) : timer;
    const spec = input.target ? bundle.regenerate : bundle.generate;
    const payload = {
      model: config.model,
      store: false,
      max_output_tokens: config.maxTokens,
      instructions: spec.instructions,
      input: JSON.stringify(input),
      text: { format: { ...spec.text.format, type: "json_schema" as const } },
    };
    if (metrics)
      metrics.inputHmac = metrics.signer.sign("input", payload.input);
    if (requestSignal.aborted || performance.now() >= deadline)
      throw new Failure(504, "NOT_SENT");
    const start = performance.now();
    let response;
    try {
      response = await client.responses.create(payload, {
        maxRetries: 0,
        signal: requestSignal,
        timeout,
      });
    } catch (error) {
      if (metrics) metrics.sdkMs = performance.now() - start;
      if (error instanceof OpenAI.APIError) metrics?.error(error);
      if (signal?.aborted) throw new Failure(499, "CANCELLED");
      if (timer.aborted || error instanceof OpenAI.APIConnectionTimeoutError)
        throw new Failure(504, "TIMEOUT");
      if (error instanceof OpenAI.APIError && error.status === 429) {
        const header = error.headers?.get("retry-after");
        const retryAfter =
          header &&
          (/^\d{1,10}$/.test(header) ||
            /^\w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(header))
            ? header
            : undefined;
        throw new Failure(429, "RATE_LIMIT", retryAfter);
      }
      if (error instanceof SyntaxError)
        throw new Failure(502, "INVALID_OUTPUT");
      if (
        error instanceof OpenAI.APIError &&
        error.status &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408
      )
        throw new Failure(502, "PROVIDER_REJECTED");
      throw new Failure(502, "PROVIDER_ERROR");
    }
    if (metrics) metrics.sdkMs = performance.now() - start;
    if (!response || typeof response !== "object")
      throw new Failure(502, "INVALID_OUTPUT");
    metrics?.response(response);
    if (response.incomplete_details?.reason === "max_output_tokens")
      throw new Failure(502, "MODEL_OUTPUT_TRUNCATED");
    if (response.status !== "completed") throw new Failure(502, "INCOMPLETE");
    if (!Array.isArray(response.output))
      throw new Failure(502, "INVALID_OUTPUT");
    if (
      response.output.some(
        (o) =>
          o?.type === "message" &&
          Array.isArray(o.content) &&
          o.content.some((c) => c?.type === "refusal"),
      )
    )
      throw new Failure(502, "MODEL_REFUSAL");
    try {
      return (input.target ? scene : generation).parse(
        JSON.parse(response.output_text),
      );
    } catch {
      throw new Failure(502, "INVALID_OUTPUT");
    }
  };
  return Object.assign(generate, { requestedModel: config.model });
}
