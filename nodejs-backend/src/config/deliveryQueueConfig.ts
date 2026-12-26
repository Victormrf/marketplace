import type { RedisOptions } from "ioredis";
import { ValidationError } from "../utils/customErrors";

export type DeliveryQueueConfig = {
  connection: RedisOptions;
  prefix: string;
  concurrency: number;
};

export function deliveryQueueConfig(
  env: NodeJS.ProcessEnv = process.env,
): DeliveryQueueConfig {
  let url: URL;
  try {
    url = new URL(env.DELIVERY_REDIS_URL ?? "");
  } catch {
    throw new ValidationError("DELIVERY_REDIS_URL is required");
  }
  const db =
    url.pathname === "/" || url.pathname === ""
      ? 0
      : Number(url.pathname.slice(1));
  const concurrency = Number(env.DELIVERY_WORKER_CONCURRENCY ?? "1");
  const prefix = env.DELIVERY_QUEUE_PREFIX ?? "marketplace-delivery";
  if (
    !["redis:", "rediss:"].includes(url.protocol) ||
    !url.hostname ||
    url.search ||
    url.hash ||
    !Number.isInteger(db) ||
    db < 0 ||
    db > 15 ||
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > 4 ||
    !/^[a-z0-9-]{1,80}$/.test(prefix)
  ) {
    throw new ValidationError("Invalid delivery queue configuration");
  }
  return {
    prefix,
    concurrency,
    connection: {
      host: url.hostname,
      port: Number(url.port || 6379),
      db,
      username: url.username ? decodeURIComponent(url.username) : undefined,
      password: url.password ? decodeURIComponent(url.password) : undefined,
      tls: url.protocol === "rediss:" ? {} : undefined,
      connectTimeout: 3000,
    },
  };
}

export function discoveryInterval(env: NodeJS.ProcessEnv = process.env) {
  const interval = Number(env.DELIVERY_DISCOVERY_INTERVAL_MS ?? "300000");
  if (
    !Number.isSafeInteger(interval) ||
    interval < 60000 ||
    interval > 86400000
  ) {
    throw new ValidationError("Discovery interval must be 60000–86400000 ms");
  }
  return interval;
}
