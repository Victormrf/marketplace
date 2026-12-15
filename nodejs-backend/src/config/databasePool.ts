import { ValidationError } from "../utils/customErrors";

export const DEFAULT_DATABASE_CONNECTION_LIMIT = 10;
export const MAX_DATABASE_CONNECTION_LIMIT = 100;
export const DEFAULT_DATABASE_POOL_TIMEOUT_S = 10;
export const MAX_DATABASE_POOL_TIMEOUT_S = 120;

/** Where a pool setting came from; the URL always wins. */
export type DatabasePoolSource = "url" | "env" | "default";

export type DatabasePoolConfig = {
  /** DATABASE_URL with the pool parameters added; undefined without a URL. */
  url: string | undefined;
  connectionLimit: number;
  poolTimeoutS: number;
  connectionLimitSource: DatabasePoolSource;
  poolTimeoutSource: DatabasePoolSource;
};

function parseSetting(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): { value: number; source: DatabasePoolSource } {
  if (raw === undefined || raw.trim() === "") {
    return { value: fallback, source: "default" };
  }

  const value = Number(raw);

  if (!/^\d+$/.test(raw.trim()) || value < min || value > max) {
    throw new ValidationError(
      `${name} must be an integer between ${min} and ${max}`,
    );
  }

  return { value, source: "env" };
}

function urlSetting(
  name: string,
  raw: string,
  min: number,
  max: number,
): number {
  const value = Number(raw);

  if (!/^\d+$/.test(raw.trim()) || value < min || value > max) {
    throw new ValidationError(
      `DATABASE_URL parameter ${name} must be an integer between ${min} and ${max}`,
    );
  }

  return value;
}

/**
 * Makes the Prisma pool of this process explicit. DATABASE_CONNECTION_LIMIT
 * and DATABASE_POOL_TIMEOUT_S are added to DATABASE_URL only when the URL
 * does not already carry connection_limit or pool_timeout, so a URL built by
 * the load harness keeps priority. Every process (API, worker, job) opens its
 * own pool of this size.
 */
export function databasePoolConfig(
  env: NodeJS.ProcessEnv = process.env,
): DatabasePoolConfig {
  const fromEnvLimit = parseSetting(
    "DATABASE_CONNECTION_LIMIT",
    env.DATABASE_CONNECTION_LIMIT,
    DEFAULT_DATABASE_CONNECTION_LIMIT,
    1,
    MAX_DATABASE_CONNECTION_LIMIT,
  );
  const fromEnvTimeout = parseSetting(
    "DATABASE_POOL_TIMEOUT_S",
    env.DATABASE_POOL_TIMEOUT_S,
    DEFAULT_DATABASE_POOL_TIMEOUT_S,
    1,
    MAX_DATABASE_POOL_TIMEOUT_S,
  );
  const raw = env.DATABASE_URL;

  if (raw === undefined || raw.trim() === "") {
    return {
      url: undefined,
      connectionLimit: fromEnvLimit.value,
      poolTimeoutS: fromEnvTimeout.value,
      connectionLimitSource: fromEnvLimit.source,
      poolTimeoutSource: fromEnvTimeout.source,
    };
  }

  let url: URL;

  try {
    url = new URL(raw);
  } catch {
    // Never echo the value: it may hold credentials.
    throw new ValidationError("DATABASE_URL is not a valid URL");
  }

  const params = url.searchParams;
  const urlLimit = params.get("connection_limit");
  const urlTimeout = params.get("pool_timeout");
  let connectionLimit = fromEnvLimit.value;
  let connectionLimitSource = fromEnvLimit.source;
  let poolTimeoutS = fromEnvTimeout.value;
  let poolTimeoutSource = fromEnvTimeout.source;

  if (urlLimit !== null) {
    connectionLimit = urlSetting(
      "connection_limit",
      urlLimit,
      1,
      MAX_DATABASE_CONNECTION_LIMIT,
    );
    connectionLimitSource = "url";
  } else {
    params.set("connection_limit", String(connectionLimit));
  }

  if (urlTimeout !== null) {
    // Prisma accepts 0 (wait forever); the URL keeps that choice.
    poolTimeoutS = urlSetting(
      "pool_timeout",
      urlTimeout,
      0,
      MAX_DATABASE_POOL_TIMEOUT_S,
    );
    poolTimeoutSource = "url";
  } else {
    params.set("pool_timeout", String(poolTimeoutS));
  }

  return {
    url: url.toString(),
    connectionLimit,
    poolTimeoutS,
    connectionLimitSource,
    poolTimeoutSource,
  };
}
