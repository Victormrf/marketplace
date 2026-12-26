"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_UPLOAD_FILES = exports.MAX_UPLOAD_FILE_BYTES = void 0;
exports.uploadParams = uploadParams;
exports.createMulterStorage = createMulterStorage;
const node_crypto_1 = require("node:crypto");
const multer_1 = __importDefault(require("multer"));
const cloudinary_1 = __importDefault(require("./cloudinary"));
const cloudinaryStorage_1 = require("./cloudinaryStorage");
exports.MAX_UPLOAD_FILE_BYTES = 5 * 1024 * 1024;
exports.MAX_UPLOAD_FILES = 1;
/** The client's file name never reaches the public id. */
function uploadParams(folder) {
    return {
        folder,
        allowed_formats: ["jpg", "jpeg", "png", "webp"],
        public_id: (0, node_crypto_1.randomUUID)(),
    };
}
function createMulterStorage(folder) {
    const storage = new cloudinaryStorage_1.CloudinaryStorage(cloudinary_1.default.uploader, () => uploadParams(folder));
    return (0, multer_1.default)({
        storage,
        limits: { fileSize: exports.MAX_UPLOAD_FILE_BYTES, files: exports.MAX_UPLOAD_FILES },
    });
}
