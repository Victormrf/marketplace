"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CloudinaryStorage = void 0;
/**
 * Multer storage that streams each file to Cloudinary, without a temporary
 * copy. `path` is the public URL, `size` the stored bytes and `filename` the
 * public id, which is what `_removeFile` needs to delete the image.
 */
class CloudinaryStorage {
    constructor(uploader, params) {
        this.uploader = uploader;
        this.params = params;
    }
    _handleFile(_req, file, callback) {
        const source = file.stream;
        let upload;
        let settled = false;
        // Several events can report the same failure; multer must hear only once.
        const fail = (error) => {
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
                    fail(error !== null && error !== void 0 ? error : new Error("Cloudinary returned no result"));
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
        }
        catch (error) {
            // The SDK throws at once when its credentials are missing.
            fail(error);
            return;
        }
        // Stays attached: a late error without a listener would end the process.
        upload.on("error", fail);
        source.pipe(upload);
    }
    _removeFile(_req, file, callback) {
        this.uploader.destroy(file.filename, { invalidate: true }, (error) => {
            var _a;
            callback((_a = error) !== null && _a !== void 0 ? _a : null);
        });
    }
}
exports.CloudinaryStorage = CloudinaryStorage;
