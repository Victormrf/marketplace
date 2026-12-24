import { ValidationError } from "../utils/customErrors";

/** Local Next.js; used when CORS_ALLOWED_ORIGINS is unset outside production. */
export const DEFAULT_DEVELOPMENT_ORIGINS = ["http://localhost:3000"];

function isExactOrigin(value: string): boolean {
  try {
    const url = new URL(value);

    return (
      ["http:", "https:"].includes(url.protocol) &&
      // The URL parser accepts "*" in a host name.
      !value.includes("*") &&
      // The browser sends the normalized origin: no path, slash or default port.
      url.origin === value
    );
  } catch {
    return false;
  }
}

/**
 * CORS_ALLOWED_ORIGINS: exact origins separated by commas. Unset means the
 * local frontend outside production and no origin at all in production, where
 * the browser reaches the API only through the Next.js server.
 */
export function corsAllowedOrigins(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const raw = env.CORS_ALLOWED_ORIGINS;

  if (raw === undefined || raw.trim() === "") {
    return env.NODE_ENV === "production"
      ? []
      : [...DEFAULT_DEVELOPMENT_ORIGINS];
  }

  const origins = raw.split(",").map((origin) => origin.trim());
  const invalid = origins.findIndex((origin) => !isExactOrigin(origin));

  if (invalid >= 0) {
    throw new ValidationError(
      `CORS_ALLOWED_ORIGINS entry ${invalid + 1} is not an exact origin; ` +
        "use scheme://host[:port], without *, path, query or trailing slash",
    );
  }

  return origins;
}
