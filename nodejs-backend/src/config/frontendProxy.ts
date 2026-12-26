import { ValidationError } from "../utils/customErrors";

export const MIN_FRONTEND_PROXY_SECRET_LENGTH = 32;
/** Visible ASCII only: the value travels in an HTTP header. */
const HEADER_VALUE_PATTERN = /^[\x21-\x7e]+$/;

/**
 * FRONTEND_PROXY_SECRET: shared with the Next.js server, which proves with it
 * that the visitor address it sends is trustworthy. Unset means the API only
 * believes the address it resolves by itself.
 */
export function frontendProxySecret(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const secret = env.FRONTEND_PROXY_SECRET?.trim();

  if (!secret) {
    return undefined;
  }

  if (
    secret.length < MIN_FRONTEND_PROXY_SECRET_LENGTH ||
    !HEADER_VALUE_PATTERN.test(secret)
  ) {
    throw new ValidationError(
      `FRONTEND_PROXY_SECRET must have at least ${MIN_FRONTEND_PROXY_SECRET_LENGTH} visible ASCII characters, without spaces`,
    );
  }

  return secret;
}
