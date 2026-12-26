import { createHmac } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { isIP } from "node:net";
import type { PoolConfig } from "pg";
import { z } from "zod";
import { auditSigner } from "./telemetry.ts";

type Env = NodeJS.ProcessEnv;
export function localPreview(e: Env) {
  return (
    !e.NODE_ENV &&
    e.PGHOST === resolve(".preview") &&
    e.PGDATABASE === "postgres"
  );
}

function external(path: string, name: string) {
  if (isAbsolute(path) && !path.split(sep).includes(".preview")) {
    try {
      const real = realpathSync(path);
      if (!real.split(sep).includes(".preview")) return real;
    } catch {
      /* Avoid exposing paths in startup errors. */
    }
  }
  throw new Error("INVALID_CONFIG: " + name);
}

function previewFile(path: string, name: string) {
  try {
    const real = realpathSync(resolve(path));
    const previewDir = realpathSync(resolve(".preview")) + sep;
    if (real.startsWith(previewDir)) return real;
  } catch {
    /* Avoid exposing paths in startup errors. */
  }
  throw new Error("INVALID_CONFIG: " + name);
}

const number = z
  .string()
  .regex(/^[0-9]+$/)
  .transform(Number)
  .pipe(z.int().positive());

export const databaseSchema = z
  .object({
    NODE_ENV: z.enum(["development", "preview", "production"]),
    DB_POOL_MAX: number.default(15),
    DATABASE_URL: z.string().refine((value) => {
      try {
        const u = new URL(value);
        decodeURIComponent(value);
        return (
          value.startsWith("postgresql://") &&
          !!u.hostname &&
          !/[\s#]/.test(value) &&
          !u.hostname.includes("%") &&
          /^\/[^/]+$/.test(u.pathname) &&
          u.port !== "0" &&
          [...u.searchParams.keys()].every((k) => k === "sslmode") &&
          u.searchParams.getAll("sslmode").length <= 1 &&
          ["disable", "require", "verify-full", null].includes(
            u.searchParams.get("sslmode"),
          )
        );
      } catch {
        return false;
      }
    }, "Expected postgresql://host/database"),
  })
  .refine(
    (e) =>
      e.NODE_ENV !== "production" ||
      new URL(e.DATABASE_URL).searchParams.get("sslmode") !== "disable",
    {
      path: ["DATABASE_URL"],
      message: "TLS required in production",
      when: (payload) =>
        z.object({ DATABASE_URL: z.url() }).safeParse(payload.value).success,
    },
  );

type ParsedDb = z.infer<typeof databaseSchema>;

function buildPoolConfig(data: ParsedDb, sslRootCert?: string): PoolConfig {
  const timeouts = { connectionTimeoutMillis: 3000, idleTimeoutMillis: 30000 };
  const { DATABASE_URL, DB_POOL_MAX, NODE_ENV } = data;
  const url = new URL(DATABASE_URL);
  const mode = url.searchParams.get("sslmode");
  const ssl =
    NODE_ENV === "production" || mode === "verify-full" || mode === "require";
  return {
    ...timeouts,
    max: DB_POOL_MAX,
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port: Number(url.port || 5432),
    database: decodeURIComponent(url.pathname.slice(1)),
    user: decodeURIComponent(url.username) || undefined,
    password: decodeURIComponent(url.password) || undefined,
    ssl: ssl
      ? {
          rejectUnauthorized: true,
          ...(sslRootCert
            ? {
                ca: readFileSync(
                  external(sslRootCert, "PGSSLROOTCERT"),
                  "utf8",
                ),
              }
            : {}),
        }
      : false,
  };
}

export function databaseConfig(e: Env): PoolConfig {
  if (localPreview(e))
    return {
      connectionTimeoutMillis: 3000,
      idleTimeoutMillis: 30000,
      host: e.PGHOST,
      database: "postgres",
      max: 15,
      ssl: false,
    };
  const parsed = databaseSchema.safeParse(e);
  if (!parsed.success)
    throw new Error(
      "INVALID_CONFIG: " +
        parsed.error.issues.map((i) => i.path.join(".")).join(", "),
    );
  return buildPoolConfig(parsed.data, e.PGSSLROOTCERT);
}

export const serverSchema = databaseSchema
  .safeExtend({
    PORT: number.pipe(z.int().max(65535)).default(3000),
    SESSION_SECRET: z
      .string()
      .refine((v) => v.trim().length >= 32, "Minimum 32 characters"),
    OPENAI_API_KEY: z.string().trim().optional(),
    APP_ORIGIN: z
      .string()
      .refine(
        (v) =>
          URL.canParse(v) && /^https?:\/\//.test(v) && new URL(v).origin === v,
        "Expected an HTTP(S) origin without a trailing slash",
      ),
    TRUSTED_PROXY_IPS: z
      .string()
      .default("")
      .transform((v) => (v ? v.split(",").map((s) => s.trim()) : []))
      .pipe(z.array(z.string().refine((v) => !!isIP(v)))),
  })
  .refine(
    (e) => {
      if (e.NODE_ENV !== "production" || !URL.canParse(e.APP_ORIGIN))
        return true;
      const { protocol, hostname } = new URL(e.APP_ORIGIN);
      return (
        protocol === "https:" &&
        hostname !== "0.0.0.0" &&
        hostname !== "[::]" &&
        hostname !== "[::ffff:0:0]" &&
        !/(^|\.)localhost\.?$|^127\.|^\[::1\]$|^\[::ffff:7f/i.test(hostname)
      );
    },
    {
      path: ["APP_ORIGIN"],
      message: "Production requires HTTPS and an external host",
    },
  )
  .refine((e) => e.NODE_ENV === "preview" || !!e.OPENAI_API_KEY, {
    path: ["OPENAI_API_KEY"],
    message: "Required outside preview",
  });

export function serverConfig(e: Env) {
  const local = localPreview(e);
  // Only the existing socket-based launcher may run without an API credential.
  const settings = serverSchema.parse(
    local
      ? {
          ...e,
          NODE_ENV: "preview",
          PORT: e.PORT ?? "4173",
          APP_ORIGIN: e.AUTH_ORIGIN ?? "https://localhost:" + (e.PORT ?? 4173),
          SESSION_SECRET:
            e.BETTER_AUTH_SECRET ??
            readFileSync(
              previewFile(
                e.AUTH_SECRET_PATH ?? ".preview/auth-secret",
                "AUTH_SECRET_PATH",
              ),
              "utf8",
            ).trim(),
          DATABASE_URL: e.DATABASE_URL ?? "postgresql://localhost/postgres",
          TRUSTED_PROXY_IPS: "",
        }
      : e,
  );
  const {
    SESSION_SECRET: authSecret,
    APP_ORIGIN: origin,
    PORT: port,
  } = settings;

  const key = e.STORYBOARD_AUDIT_KEY,
    version = e.STORYBOARD_AUDIT_KEY_VERSION;
  if (
    (key === undefined) !== (version === undefined) ||
    (key !== undefined &&
      (key.trim().length < 32 || key.trim() === authSecret.trim())) ||
    (version !== undefined && version.trim().length === 0)
  )
    throw new Error("INVALID_AUDIT_CONFIG");

  const audit = auditSigner(
    key ??
      createHmac("sha256", authSecret)
        .update("storyboard/audit/local-v1")
        .digest("hex"),
    version ?? "local-v1",
  );
  const cert =
    e.TLS_CERT_PATH ?? (local ? ".preview/localhost.crt" : undefined);
  const privateKey =
    e.TLS_KEY_PATH ?? (local ? ".preview/localhost.key" : undefined);
  if (!!cert !== !!privateKey)
    throw new Error("INVALID_CONFIG: TLS_CERT_PATH and TLS_KEY_PATH");
  const tls =
    cert && privateKey
      ? {
          key: readFileSync(
            local
              ? previewFile(privateKey, "TLS_KEY_PATH")
              : external(privateKey, "TLS_KEY_PATH"),
          ),
          cert: readFileSync(
            local
              ? previewFile(cert, "TLS_CERT_PATH")
              : external(cert, "TLS_CERT_PATH"),
          ),
        }
      : undefined;
  return {
    ...settings,
    database: local
      ? databaseConfig(e)
      : buildPoolConfig(settings, e.PGSSLROOTCERT),
    authSecret,
    audit,
    origin,
    port,
    host: e.LISTEN_HOST ?? "127.0.0.1",
    tls,
  };
}
