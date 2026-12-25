import { requestTrace } from "./telemetry.ts";
import { Failure } from "./model.ts";
import type { service } from "./service.ts";
import { z } from "zod";

// The server authenticates the session before dispatching here.
export async function storyboardHttp(
  handle: ReturnType<typeof service>,
  owner: string,
  method: string,
  url: URL,
  body: unknown,
  key: string | undefined,
  signal: AbortSignal,
  deadline = Infinity,
  trace = requestTrace(),
) {
  const headers = new Headers({ "X-Request-Id": trace.requestId });
  try {
    const route = url.pathname.match(
      /^\/projects\/([\w-]+)\/storyboard(?:\/(operations|generate|scenes\/([\w-]+)\/regenerate))?$/,
    );
    if (!route) throw new Failure(404, "NOT_FOUND");
    const [, project, suffix, target] = route;
    let action: Parameters<typeof handle>[2] | undefined;
    if (suffix === "operations") {
      if (method === "GET") action = "operations";
    } else if (suffix) {
      if (method === "POST") action = target ? "regenerate" : "generate";
    } else if (method === "GET") {
      action = url.searchParams.get("recover") === "1" ? "recover" : "read";
    } else if (method === "PUT") action = "save";
    if (!action) throw new Failure(405, "METHOD");

    const result = await handle(
      owner,
      project,
      action,
      body,
      key,
      target,
      signal,
      (id, source) => {
        headers.set("Storyboard-Operation-Id", id);
        if (source) headers.set("Storyboard-Source", source);
      },
      deadline,
      trace,
    );
    // Older clients validate a strict Board and cannot round-trip server metadata.
    const legacy =
      url.searchParams.get("metadata") !== "1" &&
      (action === "recover" ||
        (action === "save" &&
          !(body && typeof body === "object" && "operations" in body)));
    if (legacy && result && "provenance" in result) {
      const { provenance, ...document } = result;
      return Response.json(document, { headers });
    }
    return Response.json(result, { headers });
  } catch (error) {
    if (error instanceof Failure) {
      // Ownership may change after the SDK request has already been reserved.
      if (error.status === 404) {
        headers.delete("Storyboard-Operation-Id");
        headers.delete("Storyboard-Source");
      }
      if (error.retryAfter) headers.set("Retry-After", error.retryAfter);
      return Response.json(
        { error: error.message },
        { status: error.status, headers },
      );
    }
    if (error instanceof z.ZodError)
      return Response.json(
        { error: "INVALID_INPUT" },
        { status: 422, headers },
      );
    throw error;
  }
}
