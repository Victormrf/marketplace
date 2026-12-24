import type { ErrorRequestHandler } from "express";
import { MulterError } from "multer";

/**
 * Answers the upload limits without exposing the multer error. Any other
 * failure (storage, Cloudinary) follows the default error path.
 */
export const uploadErrors: ErrorRequestHandler = (error, _req, res, next) => {
  if (!(error instanceof MulterError)) {
    next(error);
    return;
  }

  if (error.code === "LIMIT_FILE_SIZE") {
    res.status(413).json({ error: "File too large" });
    return;
  }

  res.status(400).json({ error: "Invalid file upload" });
};
