import { randomUUID } from "node:crypto";
import { CloudinaryStorage } from "multer-storage-cloudinary";
import multer from "multer";
import cloudinary from "./cloudinary";

export const MAX_UPLOAD_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_UPLOAD_FILES = 1;

/** The client's file name never reaches the public id. */
export function uploadParams(folder: string) {
  return {
    folder,
    allowed_formats: ["jpg", "jpeg", "png", "webp"],
    public_id: randomUUID(),
  };
}

export function createMulterStorage(folder: string) {
  const storage = new CloudinaryStorage({
    cloudinary,
    params: async () => uploadParams(folder),
  });

  return multer({
    storage,
    limits: { fileSize: MAX_UPLOAD_FILE_BYTES, files: MAX_UPLOAD_FILES },
  });
}
