import { z } from "zod";

export const minPasswordLength = 12;
export const maxPasswordLength = 128;
export const email = z.string().trim().toLowerCase().max(254).pipe(z.email());

// Existing passwords must remain usable when the signup policy changes.
export const currentPassword = z.string().min(1).max(maxPasswordLength);
export const password = currentPassword
  .min(minPasswordLength)
  .refine(
    (value) => value.trim().length > 0,
    "Пароль не может состоять только из пробелов.",
  );

export const credentials = z.strictObject({ email, password: currentPassword });
export const registration = credentials.extend({
  password,
  marketing: z.boolean().default(false),
});

export type Credentials = z.infer<typeof credentials>;
export type Registration = z.infer<typeof registration>;
