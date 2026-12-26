import { cleanupTelemetry } from "./telemetry.ts";
import { cleanupOperations } from "./operations.ts";
import { cleanupEvidence } from "./provenance.ts";
import { betterAuth } from "better-auth";
import type { BetterAuthOptions } from "better-auth";
import { passkey } from "@better-auth/passkey";
import { hash, verify } from "@node-rs/argon2";
import { createHmac, randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import {
  credentials,
  registration,
  email,
  password,
  currentPassword,
  minPasswordLength,
  maxPasswordLength,
} from "./credentials.ts";

import { Failure } from "./model.ts";
import { allowedOrigin } from "./http-policy.ts";

type Provider = "google" | "github" | "apple";
type Mail = (address: string, link: string) => Promise<void>;

export function deliveryFailure(error: unknown, deliveryId: string) {
  const diagnostic = z
    .object({
      code: z
        .enum([
          "EAUTH",
          "ECONNECTION",
          "ECONNREFUSED",
          "ETIMEDOUT",
          "ESOCKET",
          "EENVELOPE",
          "EMESSAGE",
          "EDNS",
          "ETLS",
          "UNKNOWN",
        ])
        .catch("UNKNOWN"),
      responseCode: z.number().int().min(400).max(599).optional(),
    })
    .safeParse(error);
  return {
    event: "RESET_DELIVERY_FAILED",
    deliveryId,
    code: diagnostic.data?.code ?? "UNKNOWN",
    smtpStatus: diagnostic.data?.responseCode,
  };
}

function enabledProviders(env: NodeJS.ProcessEnv) {
  return (["google", "github", "apple"] as const).filter(
    (name) =>
      env[name.toUpperCase() + "_CLIENT_ID"] &&
      env[name.toUpperCase() + "_CLIENT_SECRET"],
  );
}

export function authConfig(
  db: Pool,
  origin: string,
  secret: string,
  mail?: Mail,
  env: NodeJS.ProcessEnv = process.env,
) {
  const providers = enabledProviders(env);
  const production = env.NODE_ENV === "production";
  function social(name: Provider, scope: string[]) {
    if (!providers.includes(name)) return undefined;
    return {
      clientId: env[name.toUpperCase() + "_CLIENT_ID"]!,
      clientSecret: env[name.toUpperCase() + "_CLIENT_SECRET"]!,
      disableDefaultScope: true,
      scope,
      includeGrantedScopes: false,
    };
  }
  return {
    baseURL: origin,
    secret,
    database: db,
    logger: { disabled: true },
    trustedOrigins: [
      origin,
      ...(providers.includes("apple") ? ["https://appleid.apple.com"] : []),
    ],
    advanced: {
      // Better Auth otherwise adds its own __Secure- prefix to the explicit name.
      useSecureCookies: false,
      cookies: {
        session_token: {
          name: production ? "__Host-session" : "session",
          attributes: {
            path: "/",
            secure: production,
            httpOnly: true,
            sameSite: "lax",
          },
        },
      },
      defaultCookieAttributes: {
        secure: production,
        httpOnly: true,
        sameSite: "lax",
      },
      ipAddress: { disableIpTracking: true },
    },
    session: {
      cookieCache: { enabled: false },
      expiresIn: 86400 * 7,
      updateAge: 86400,
      freshAge: 300,
    },
    verification: { storeIdentifier: "hashed" },
    user: {
      deleteUser: { enabled: true },
      additionalFields: {
        marketing: { type: "boolean", required: false, defaultValue: false },
      },
    },
    account: { accountLinking: { enabled: false }, encryptOAuthTokens: true },
    socialProviders: {
      google: social("google", ["openid", "email"]),
      github: social("github", ["user:email"]),
      apple: social("apple", ["email"]),
    },
    plugins: [
      passkey({
        rpID: new URL(origin).hostname,
        rpName: "Кадр",
        origin,
        authenticatorSelection: {
          residentKey: "required",
          userVerification: "required",
        },
      }),
    ],
    databaseHooks: {
      user: {
        create: {
          before: async (user) => ({
            data: { ...user, name: "Кадр", image: null },
          }),
        },
      },
    },
    emailAndPassword: {
      enabled: true,
      autoSignIn: false,
      minPasswordLength,
      maxPasswordLength,
      revokeSessionsOnPasswordReset: true,
      resetPasswordTokenExpiresIn: 900,
      password: {
        hash: (value) =>
          hash(value, {
            algorithm: 2,
            memoryCost: 65536,
            timeCost: 3,
            parallelism: 1,
          }),
        verify: ({ hash, password }) => verify(hash, password),
      },
      sendResetPassword: async ({ user, token }) => {
        if (!mail) return;
        const deliveryId = randomUUID();
        void Promise.resolve()
          .then(() =>
            mail(user.email, origin + "/#reset=" + encodeURIComponent(token)),
          )
          .catch((err: unknown) =>
            console.warn(deliveryFailure(err, deliveryId)),
          );
      },
    },
  } satisfies BetterAuthOptions;
}

export function startLimitCleanup(db: Pool, flush?: () => void) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await db.query("DELETE FROM auth_limits WHERE expires <= now()");
      await cleanupEvidence(db);
      await cleanupOperations(db);
      await cleanupTelemetry(db);
    } catch {
      console.warn("AUTH_LIMIT_CLEANUP_FAILED");
    } finally {
      flush?.();
      running = false;
    }
  }, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}

export async function enforceLimit(
  limitDb: Pool | PoolClient,
  buckets: string[],
) {
  const { rows } = await limitDb.query(
    `INSERT INTO auth_limits AS a(bucket,attempts,expires)
      SELECT bucket,1,now()+interval '60 seconds' FROM unnest($1::text[]) bucket
      ON CONFLICT (bucket) DO UPDATE SET
        attempts=CASE WHEN a.expires<=now() THEN 1 ELSE a.attempts+1 END,
        expires=CASE WHEN a.expires<=now() THEN EXCLUDED.expires ELSE a.expires END
      RETURNING attempts`,
    [buckets],
  );
  if (rows.some((r) => r.attempts > 8)) throw new Failure(429, "RATE_LIMIT");
}

export function createAuth(
  db: Pool,
  origin: string,
  secret: string,
  mail?: Mail,
  {
    env = process.env,
    limitDb = db,
  }: { env?: NodeJS.ProcessEnv; limitDb?: Pool | PoolClient } = {},
) {
  const config = authConfig(db, origin, secret, mail, env);
  const providers = enabledProviders(env);
  const auth = betterAuth(config);
  async function limit(route: string, ip: string, address?: string) {
    const keys = ["ip:" + ip];
    if (address) keys.push("email:" + address);
    const buckets = keys
      .map((key) =>
        createHmac("sha256", secret)
          .update(route + "|" + key)
          .digest("hex"),
      )
      .sort();
    await enforceLimit(limitDb, buckets);
  }
  async function session(headers: Headers) {
    const data = await auth.api.getSession({ headers });
    if (!data) throw new Failure(401, "UNAUTHORIZED");
    return data;
  }
  async function route(req: Request, ip: string) {
    const url = new URL(req.url);
    const path = url.pathname;
    const json = (data: unknown, status = 200) =>
      Response.json(data, { status });

    if (/^\/api\/auth\/callback\/(apple|google|github)$/.test(path))
      return auth.handler(req);

    const cookie = req.headers.get("cookie") ?? "";

    if (req.method === "GET" && path === "/auth/session") {
      const sessionHeaders = new Headers({ cookie });
      const current = await auth.api.getSession({ headers: sessionHeaders });
      const user = current?.user;
      const hasPassword =
        user &&
        !!(
          await db.query(
            'SELECT 1 FROM account WHERE "userId"=$1 AND password IS NOT NULL',
            [user.id],
          )
        ).rowCount;
      return json({
        providers,
        resetEnabled: !!mail,
        user: user
          ? { email: user.email, marketing: user.marketing, hasPassword }
          : null,
      });
    }

    const source = {
      origin: req.headers.get("origin") ?? undefined,
      referer: req.headers.get("referer") ?? undefined,
    };
    if (req.method !== "POST" || !allowedOrigin(req.method, source, origin))
      throw new Failure(403, "FORBIDDEN");

    const headers = new Headers({
      "content-type": "application/json",
      cookie,
    });
    if (source.origin !== undefined) headers.set("origin", source.origin);
    else if (source.referer) headers.set("referer", source.referer);

    async function call(endpoint: string, body?: unknown) {
      return auth.handler(
        new Request(origin + "/api/auth/" + endpoint, {
          headers,
          method: body === undefined ? "GET" : "POST",
          body: JSON.stringify(body),
        }),
      );
    }
    function result(response: Response, error = "AUTH_FAILED") {
      const out = response.ok
        ? json({ ok: true })
        : json({ error }, response.status);
      for (const cookieHeader of response.headers.getSetCookie())
        out.headers.append("set-cookie", cookieHeader);
      return out;
    }

    const raw = await req.text();
    const body = raw.length ? JSON.parse(raw) : {};
    if (
      [
        "/register",
        "/login",
        "/reset-password",
        "/reset-password/confirm",
      ].includes(path)
    ) {
      const parsed = email.safeParse(body?.email);
      await limit(path, ip, parsed.success ? parsed.data : undefined);
    }
    switch (path) {
      case "/register": {
        const input = registration.parse(body);
        return result(await call("sign-up/email", { ...input, name: "Кадр" }));
      }
      case "/login": {
        const input = credentials.safeParse(body);
        if (!input.success) return json({ error: "INVALID_LOGIN" }, 401);
        const response = await call("sign-in/email", input.data);
        if (!response.ok) return json({ error: "INVALID_LOGIN" }, 401);
        return result(response);
      }
      case "/reset-password": {
        const input = z.strictObject({ email }).parse(body);
        if (mail) await call("request-password-reset", input);
        return json({ ok: true });
      }
      case "/reset-password/confirm": {
        const input = z
          .strictObject({
            token: z.string().min(1).max(256),
            newPassword: password,
          })
          .parse(body);
        return result(await call("reset-password", input), "RESET_FAILED");
      }
      case "/auth/social": {
        const { provider } = z
          .strictObject({ provider: z.enum(["google", "github", "apple"]) })
          .parse(body);
        if (!providers.includes(provider)) throw new Failure(400, "DISABLED");
        return call("sign-in/social", {
          provider,
          callbackURL: origin + "/",
          disableRedirect: true,
        });
      }
      case "/auth/logout":
        return result(await call("sign-out", {}));
      case "/auth/marketing": {
        const input = z.strictObject({ marketing: z.boolean() }).parse(body);
        return result(
          await auth.api.updateUser({ headers, body: input, asResponse: true }),
        );
      }
      case "/auth/delete": {
        const { user } = await session(headers);
        await limit(path, ip, user.email);
        const credential = await db.query(
          'SELECT 1 FROM account WHERE "userId"=$1 AND password IS NOT NULL',
          [user.id],
        );
        const input = credential.rowCount
          ? { password: currentPassword.parse(body?.password) }
          : {};
        return result(await call("delete-user", input), "DELETE_FAILED");
      }
      case "/auth/key/register-options":
      case "/auth/key/register": {
        const current = await session(headers);
        if (Date.now() - current.session.createdAt.getTime() > 300000)
          throw new Failure(403, "FRESH_LOGIN");
        if (path.endsWith("options"))
          return call("passkey/generate-register-options");
        return result(
          await call("passkey/verify-registration", {
            response: body?.response,
          }),
        );
      }
      case "/auth/key/options":
        await limit(path, ip);
        return call("passkey/generate-authenticate-options");
      case "/auth/key/login":
        await limit(path, ip);
        return result(
          await call("passkey/verify-authentication", {
            response: body?.response,
          }),
        );
      default:
        throw new Failure(404, "NOT_FOUND");
    }
  }
  return { route, session };
}
