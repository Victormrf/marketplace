"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.uploadErrors = void 0;
const multer_1 = require("multer");
/**
 * Answers the upload limits without exposing the multer error. Any other
 * failure (storage, Cloudinary) follows the default error path.
 */
const uploadErrors = (error, _req, res, next) => {
    if (!(error instanceof multer_1.MulterError)) {
        next(error);
        return;
    }
    if (error.code === "LIMIT_FILE_SIZE") {
        res.status(413).json({ error: "File too large" });
        return;
    }
    res.status(400).json({ error: "Invalid file upload" });
};
exports.uploadErrors = uploadErrors;
