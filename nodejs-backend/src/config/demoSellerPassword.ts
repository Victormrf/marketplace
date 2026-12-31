import { ValidationError } from "../utils/customErrors";

export const MIN_DEMO_PASSWORD_LENGTH = 12;
/** bcrypt ignores everything after this many bytes. */
export const MAX_DEMO_PASSWORD_BYTES = 72;

/** Published in this repository: the development seed and the example files. */
export const PUBLIC_DEMO_PASSWORDS: readonly string[] = [
  "dev-seed-password",
  "change-me-demo-seller-password",
];

/** Password of the demonstration stores. No message carries the value. */
export function demoSellerPassword(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const password = env.DEMO_SELLER_PASSWORD;

  if (!password?.trim()) {
    throw new ValidationError("DEMO_SELLER_PASSWORD is required");
  }

  if (PUBLIC_DEMO_PASSWORDS.includes(password.trim())) {
    throw new ValidationError(
      "DEMO_SELLER_PASSWORD is a value published in the repository",
    );
  }

  if ([...password].length < MIN_DEMO_PASSWORD_LENGTH) {
    throw new ValidationError(
      `DEMO_SELLER_PASSWORD must have at least ${MIN_DEMO_PASSWORD_LENGTH} characters`,
    );
  }

  if (Buffer.byteLength(password, "utf8") > MAX_DEMO_PASSWORD_BYTES) {
    throw new ValidationError(
      `DEMO_SELLER_PASSWORD must have at most ${MAX_DEMO_PASSWORD_BYTES} bytes`,
    );
  }

  return password;
}
