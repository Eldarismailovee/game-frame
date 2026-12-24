import { z } from "zod";
import { scene } from "../release/storyboard.mts";
import type { Card } from "./model.ts";

const record = z
  .strictObject({
    key: z.uuidv4(),
    project: z.string().regex(/^[\w-]+$/),
    type: z.enum(["generate", "regenerate"]),
    time: z.number().finite(),
    target: z
      .strictObject({
        id: z.uuidv4(),
        revision: z.number().int().nonnegative(),
        fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .nullable(),
  })
  .refine((op) => (op.type === "generate") === (op.target === null));
export type Pending = z.infer<typeof record>;
const name = "storyboard.operation";
let memory: Pending | null = null;
let blocked = false;
export function remember(op: Pending | null) {
  memory = op;
  try {
    if (op) sessionStorage.setItem(name, JSON.stringify(op));
    else sessionStorage.removeItem(name);
  } catch {
    blocked = true;
  }
  return !blocked;
}
export function recall() {
  if (!blocked) {
    try {
      const raw = sessionStorage.getItem(name);
      if (raw) {
        const parsed = record.safeParse(JSON.parse(raw));
        if (parsed.success) memory = parsed.data;
        else remember(null);
      }
    } catch {
      blocked = true;
    }
  }
  return memory;
}
export const storageUnavailable = () => blocked;
export async function fingerprint(card: Card) {
  const { id, ...fields } = card;
  const data = new TextEncoder().encode(JSON.stringify(scene.parse(fields)));
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export class ApiError extends Error {
  code: string;
  retryAfter: string | null;
  constructor(code: string, retryAfter: string | null = null) {
    const messages: Record<string, string> = {
      CONFLICT:
        "Проект изменён в другой вкладке. Скопируйте правки перед обновлением.",
      RATE_LIMIT: "Достигнут лимит запросов. Попробуйте позже.",
      MODEL_REFUSAL: "Модель отказалась выполнить запрос.",
      MODEL_OUTPUT_TRUNCATED: "Ответ модели обрезан. Заполните поля вручную.",
      INCOMPLETE: "Модель вернула неполный ответ.",
      INVALID_OUTPUT: "Ответ модели не прошёл проверку.",
      INVALID_INPUT: "Проверьте заполнение полей.",
      RESULT_EXPIRED: "Срок хранения результата истёк.",
      NOT_SENT: "Запрос не отправлен. Попробуйте ещё раз.",
      OUTCOME_UNKNOWN:
        "Результат запроса неизвестен. Новая генерация может снова израсходовать токены.",
    };
    super(messages[code] ?? "Не удалось выполнить запрос. Повторите попытку.");
    this.code = code;
    this.retryAfter = retryAfter;
  }
}
export async function request<T>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
  key?: string,
  metadata?: (headers: Headers) => void,
): Promise<T> {
  const response = await fetch(path, {
    method,
    signal,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 401)
    window.dispatchEvent(new Event("session-expired"));
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new ApiError(
      response.status === 429 ? "RATE_LIMIT" : (data?.error ?? "SERVER_ERROR"),
      response.headers.get("retry-after"),
    );
  }
  metadata?.(response.headers);
  return response.json();
}

export type Generated = {
  operationId: string;
  source: "ai" | "demo";
  result: unknown;
};
function provider(headers: Headers, live: boolean) {
  const value = headers.get("Storyboard-Source");
  return value === "ai" || value === "demo" ? value : live ? "ai" : "demo";
}
export async function checkOperation(
  base: string,
  op: Pending,
  signal: AbortSignal,
  live: boolean,
): Promise<Generated | null> {
  for (const seconds of [0, 1, 2, 4, 8]) {
    if (seconds) await pause(seconds * 1000, signal);
    let source: "ai" | "demo" = live ? "ai" : "demo";
    const state = await request<{
      status: string;
      operationId: string;
      result?: unknown;
      error?: string;
      retryAfter?: string;
    }>(
      base + "/operations",
      "GET",
      undefined,
      AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      op.key,
      (h) => {
        source = provider(h, live);
      },
    );
    if (state.status === "IN_PROGRESS") continue;
    if (state.status === "SUCCEEDED")
      return { operationId: state.operationId, result: state.result, source };
    throw new ApiError(state.error ?? "OUTCOME_UNKNOWN", state.retryAfter);
  }
  return null;
}
function pause(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

export async function submitOperation(
  base: string,
  op: Pending,
  input: unknown,
  signal: AbortSignal,
  live: boolean,
): Promise<Generated | null> {
  const path = op.target
    ? "/scenes/" + op.target.id + "/regenerate"
    : "/generate";
  try {
    let operationId = "";
    let source: "ai" | "demo" = live ? "ai" : "demo";
    const result = await request<unknown>(
      base + path,
      "POST",
      input,
      AbortSignal.any([signal, AbortSignal.timeout(100000)]),
      op.key,
      (h) => {
        operationId = h.get("Storyboard-Operation-Id") ?? "";
        source = provider(h, live);
      },
    );
    if (operationId) return { operationId, result, source };
  } catch (error) {
    signal.throwIfAborted();
    if (
      error instanceof ApiError &&
      !["IN_PROGRESS", "SERVER_ERROR", "TIMEOUT", "PROVIDER_ERROR"].includes(
        error.code,
      )
    )
      throw error;
  }
  return checkOperation(base, op, signal, live);
}
