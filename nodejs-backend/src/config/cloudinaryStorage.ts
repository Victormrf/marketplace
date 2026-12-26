import type { Writable } from "node:stream";
import type { UploadApiOptions } from "cloudinary";
import type { StorageEngine } from "multer";

type HandleFile = StorageEngine["_handleFile"];
type RemoveFile = StorageEngine["_removeFile"];

/** The two uploader calls the storage needs; the Cloudinary SDK satisfies it. */
export type CloudinaryUploader = {
  upload_stream(
    options: UploadApiOptions,
    callback: (
      error?: unknown,
      result?: { secure_url: string; public_id: string; bytes: number },
    ) => void,
  ): Writable;
  destroy(
    publicId: string,
    options: { invalidate: boolean },
    callback: (error?: unknown) => void,
  ): unknown;
};

/**
 * Multer storage that streams each file to Cloudinary, without a temporary
 * copy. `path` is the public URL, `size` the stored bytes and `filename` the
 * public id, which is what `_removeFile` needs to delete the image.
 */
export class CloudinaryStorage implements StorageEngine {
  constructor(
    private readonly uploader: CloudinaryUploader,
    private readonly params: () => UploadApiOptions,
  ) {}

  _handleFile(
    _req: Parameters<HandleFile>[0],
    file: Parameters<HandleFile>[1],
    callback: Parameters<HandleFile>[2],
  ): void {
    const source = file.stream;
    let upload: Writable | undefined;
    let settled = false;

    // Several events can report the same failure; multer must hear only once.
    const fail = (error: unknown) => {
      if (settled) {
        return;
      }

      settled = true;

      if (upload) {
        source.unpipe(upload);
        upload.destroy();
      }

      // Nobody reads the file anymore: drain it, or the request would hang.
      source.resume();
      callback(error);
    };

    // Before anything else: these events may come while the upload is created.
    source.once("error", fail);
    source.once("close", () => {
      if (!source.readableEnded) {
        fail(new Error("Upload interrupted"));
      }
    });

    try {
      upload = this.uploader.upload_stream(this.params(), (error, result) => {
        if (error || !result) {
          fail(error ?? new Error("Cloudinary returned no result"));
          return;
        }

        if (settled) {
          return;
        }

        settled = true;
        callback(undefined, {
          path: result.secure_url,
          size: result.bytes,
          filename: result.public_id,
        });
      });
    } catch (error) {
      // The SDK throws at once when its credentials are missing.
      fail(error);
      return;
    }

    // Stays attached: a late error without a listener would end the process.
    upload.on("error", fail);
    source.pipe(upload);
  }

  _removeFile(
    _req: Parameters<RemoveFile>[0],
    file: Parameters<RemoveFile>[1],
    callback: Parameters<RemoveFile>[2],
  ): void {
    this.uploader.destroy(file.filename, { invalidate: true }, (error) => {
      callback((error as Error | undefined) ?? null);
    });
  }
}
