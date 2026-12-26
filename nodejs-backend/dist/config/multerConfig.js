"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_UPLOAD_FILES = exports.MAX_UPLOAD_FILE_BYTES = void 0;
exports.uploadParams = uploadParams;
exports.createMulterStorage = createMulterStorage;
const node_crypto_1 = require("node:crypto");
const multer_storage_cloudinary_1 = require("multer-storage-cloudinary");
const multer_1 = __importDefault(require("multer"));
const cloudinary_1 = __importDefault(require("./cloudinary"));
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
    const storage = new multer_storage_cloudinary_1.CloudinaryStorage({
        cloudinary: cloudinary_1.default,
        params: () => __awaiter(this, void 0, void 0, function* () { return uploadParams(folder); }),
    });
    return (0, multer_1.default)({
        storage,
        limits: { fileSize: exports.MAX_UPLOAD_FILE_BYTES, files: exports.MAX_UPLOAD_FILES },
    });
}
