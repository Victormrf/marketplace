import type { ErrorRequestHandler } from "express";
import {
  isPoolExhausted,
  respondPoolExhausted,
} from "../controllers/databaseErrorResponse";
import { logger as defaultLogger } from "../utils/logger";
import type { LogCode, Logger } from "../utils/logger";

type ErrorAnswer = {
  status: number;
  code: LogCode;
  body: { error: string } | { message: string };
};

/** Fields set by body-parser and http-errors; anything else is ignored. */
function httpErrorFields(error: unknown): { status?: number; type?: string } {
  if (typeof error !== "object" || error === null) {
    return {};
  }

  const { status, statusCode, type } = error as Record<string, unknown>;
  const candidate = status ?? statusCode;

  return {
    status: Number.isInteger(candidate) ? (candidate as number) : undefined,
    type: typeof type === "string" ? type : undefined,
  };
}

/** The answer never carries the original message, which can hold private data. */
function answerFor(error: unknown): ErrorAnswer {
  const { status, type } = httpErrorFields(error);

  if (type === "entity.parse.failed") {
    return {
      status: 400,
      code: "HTTP_BAD_REQUEST",
      body: { error: "Invalid JSON body" },
    };
  }

  if (type === "entity.too.large") {
    return {
      status: 413,
      code: "HTTP_CLIENT_ERROR",
      body: { error: "Request body too large" },
    };
  }

  if (status !== undefined && status >= 400 && status < 500) {
    return {
      status,
      code: "HTTP_CLIENT_ERROR",
      body: { error: "Invalid request" },
    };
  }

  return {
    status: 500,
    code: "HTTP_SERVER_ERROR",
    body: { message: "Internal Server Error" },
  };
}

/**
 * Last middleware: answers the errors that no route handled. Without it,
 * Express writes the raw error to stderr and, outside production, sends the
 * stack to the client.
 */
export function errorHandler(log: Logger = defaultLogger): ErrorRequestHandler {
  return (error, req, res, next) => {
    if (res.headersSent) {
      log.error("http.error.unhandled", {
        method: req.method,
        status: res.statusCode,
        code: "HTTP_SERVER_ERROR",
      });
      // Express closes the connection, but it also prints what it receives:
      // hand over a neutral error in place of the original one.
      next(new Error("Response interrupted after the headers were sent"));
      return;
    }

    if (isPoolExhausted(error)) {
      log.error("http.error.unhandled", {
        method: req.method,
        status: 503,
        code: "DATABASE_TIMEOUT",
      });
      respondPoolExhausted(error, res);
      return;
    }

    const { status, code, body } = answerFor(error);

    log[status >= 500 ? "error" : "warn"]("http.error.unhandled", {
      method: req.method,
      status,
      code,
    });
    res.status(status).json(body);
  };
}
