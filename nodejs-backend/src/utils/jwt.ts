import type { Algorithm } from "jsonwebtoken";

/** The only algorithm accepted; jwt.verify must always receive this list. */
export const JWT_ALGORITHMS: Algorithm[] = ["HS256"];

/** Lifetime of the token and of its cookie, which must end together. */
export const SESSION_DURATION_SECONDS = 60 * 60;

export function requireJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is required");
  return secret;
}

export function cookieOptions() {
  const production = process.env.NODE_ENV === "production";
  return {
    httpOnly: true,
    secure: production,
    sameSite: production ? ("none" as const) : ("lax" as const),
    maxAge: SESSION_DURATION_SECONDS * 1000,
  };
}
