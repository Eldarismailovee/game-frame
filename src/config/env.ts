import { z } from "zod";
import nodemailer from "nodemailer";
import { serverConfig } from "../config.ts";

function mailTransport() {
  const { SMTP_URL, MAIL_FROM } = process.env;
  if (!SMTP_URL || !MAIL_FROM) return null;
  try {
    return nodemailer.createTransport(SMTP_URL);
  } catch {
    // Nodemailer can include the full connection URL in error.input.
    throw new Error("INVALID_CONFIG: SMTP_URL");
  }
}

function load() {
  try {
    return { ...serverConfig(process.env), smtp: mailTransport() };
  } catch (error) {
    const problems =
      error instanceof z.ZodError
        ? error.issues
            .map((issue) => issue.path.join(".") + ": " + issue.message)
            .join("\n")
        : error instanceof Error &&
            /^INVALID_(CONFIG|AUDIT_CONFIG)/.test(error.message)
          ? error.message
          : error instanceof Error && "code" in error
            ? `File error (${String(error.code)}): Check TLS and secret files`
            : "Check TLS and secret files";

    console.error("Invalid environment:\n" + problems);
    process.exit(1);
  }
}

export const env = load();
