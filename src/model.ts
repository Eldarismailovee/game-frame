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
) => Promise<unknown>;

export class Failure extends Error {
  status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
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
  return async (input, signal) => {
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
          signal,
          timeout: input.target ? config.regenerateMs : config.generateMs,
        },
      )
      .catch((error) => {
        if (signal?.aborted) throw new Failure(499, "CANCELLED");
        if (error instanceof OpenAI.APIConnectionTimeoutError)
          throw new Failure(504, "TIMEOUT");
        if (error.status === 429) throw new Failure(429, "RATE_LIMIT");
        throw new Failure(502, "PROVIDER_ERROR");
      });
    if (response.incomplete_details?.reason === "max_output_tokens")
      throw new Failure(502, "MODEL_OUTPUT_TRUNCATED");
    if (response.status !== "completed") throw new Failure(502, "INCOMPLETE");
    if (
      response.output.some(
        (o) =>
          o.type === "message" && o.content.some((c) => c.type === "refusal"),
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
