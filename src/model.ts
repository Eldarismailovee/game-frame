import OpenAI from "openai";
import { z } from "zod";
import { scene, generation, storyboard } from "../release/storyboard.mts";
import bundle from "../release/storyboard-v1.json" with { type: "json" };

export type Board = z.infer<typeof storyboard>;
export type Card = Board["scenes"][number];
export type Input = {
  script: string;
  target?: Card;
  position?: number;
  neighbors?: string[];
};
export type Generator = (
  input: Input,
  signal?: AbortSignal,
  deadline?: number,
) => Promise<unknown>;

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
  return async (input, signal, deadline = Infinity) => {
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
    const response = await client.responses
      .create(
        {
          model: config.model,
          store: false,
          max_output_tokens: config.maxTokens,
          instructions: spec.instructions,
          input: JSON.stringify(input),
          text: { format: { ...spec.text.format, type: "json_schema" } },
        },
        {
          maxRetries: 0,
          signal: requestSignal,
          timeout,
        },
      )
      .catch((error) => {
        if (signal?.aborted) throw new Failure(499, "CANCELLED");
        if (timer.aborted || error instanceof OpenAI.APIConnectionTimeoutError)
          throw new Failure(504, "TIMEOUT");
        if (error.status === 429) {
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
        if (error.status >= 400 && error.status < 500 && error.status !== 408)
          throw new Failure(502, "PROVIDER_REJECTED");
        throw new Failure(502, "PROVIDER_ERROR");
      });
    if (!response || typeof response !== "object")
      throw new Failure(502, "INVALID_OUTPUT");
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
}
