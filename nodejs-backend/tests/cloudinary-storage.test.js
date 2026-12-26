const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { once } = require("node:events");
const { PassThrough, Writable } = require("node:stream");
const express = require("express");
const multer = require("multer");

const { CloudinaryStorage } = require("../dist/config/cloudinaryStorage.js");
const { uploadParams } = require("../dist/config/multerConfig.js");
const { uploadErrors } = require("../dist/middlewares/uploadErrors.js");

/** Uploader double: `answer` runs when the whole file was received. */
function fakeUploader(answer) {
  const uploads = [];
  const destroyed = [];

  return {
    uploads,
    destroyed,
    upload_stream(options, callback) {
      const upload = { options, bytes: 0, callback, stream: undefined };

      upload.stream = new Writable({
        write(chunk, _encoding, done) {
          upload.bytes += chunk.length;
          done();
        },
        final(done) {
          done();
          answer?.(upload);
        },
      });
      uploads.push(upload);

      return upload.stream;
    },
    destroy(publicId, options, callback) {
      destroyed.push({ publicId, options });
      callback(undefined, { result: "ok" });
    },
  };
}

function succeed(upload) {
  upload.callback(undefined, {
    secure_url: `https://images.example/${upload.options.public_id}`,
    public_id: upload.options.public_id,
    bytes: upload.bytes,
  });
}

function storageWith(uploader) {
  return new CloudinaryStorage(uploader, () =>
    uploadParams("vmarket/products"),
  );
}

/** Runs _handleFile and records every callback, to prove it is called once. */
function handle(storage, stream) {
  const calls = [];
  const first = new Promise((resolve) => {
    storage._handleFile({}, { stream }, (error, info) => {
      calls.push({ error, info });
      resolve();
    });
  });

  return { calls, first };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("a stored file reports its URL, bytes and public id", async () => {
  const uploader = fakeUploader(succeed);
  const stream = new PassThrough();
  const { calls, first } = handle(storageWith(uploader), stream);

  stream.write(Buffer.alloc(700));
  stream.end(Buffer.alloc(324));
  await first;
  await settle();

  const { options } = uploader.uploads[0];

  assert.equal(options.folder, "vmarket/products");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].error, undefined);
  assert.deepEqual(calls[0].info, {
    path: `https://images.example/${options.public_id}`,
    size: 1024,
    filename: options.public_id,
  });
});

test("the file is streamed, not buffered until the end", async () => {
  const uploader = fakeUploader(succeed);
  const stream = new PassThrough();
  const { calls, first } = handle(storageWith(uploader), stream);

  stream.write(Buffer.alloc(4096));
  await settle();
  assert.equal(uploader.uploads[0].bytes, 4096);
  assert.equal(calls.length, 0);
  stream.end();
  await first;
});

test("a Cloudinary error is reported once and the input is drained", async () => {
  const uploader = fakeUploader();
  const stream = new PassThrough({ highWaterMark: 16 });
  const { calls, first } = handle(storageWith(uploader), stream);
  const failure = { message: "Invalid image file", http_code: 400 };

  stream.write(Buffer.alloc(16));
  await settle();
  uploader.uploads[0].callback(failure);
  await first;

  // Later signals of the same failure are ignored.
  uploader.uploads[0].callback(failure);
  succeed(uploader.uploads[0]);
  stream.write(Buffer.alloc(1024));
  stream.end();
  await once(stream, "end");
  await settle();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].error, failure);
  assert.equal(uploader.uploads[0].stream.destroyed, true);
});

test("an error thrown by the SDK, or no result, also fails the file", async () => {
  const thrown = new Error("Must supply cloud_name");
  const throwing = handle(
    storageWith({
      upload_stream() {
        throw thrown;
      },
    }),
    new PassThrough(),
  );

  await throwing.first;
  assert.equal(throwing.calls[0].error, thrown);

  const empty = fakeUploader((upload) => upload.callback(undefined, undefined));
  const stream = new PassThrough();
  const { calls, first } = handle(storageWith(empty), stream);

  stream.end("x");
  await first;
  assert.match(calls[0].error.message, /no result/);
});

test("an input error or an early close fails once and stops the upload", async () => {
  for (const reason of [new Error("broken input"), undefined]) {
    const uploader = fakeUploader(succeed);
    const stream = new PassThrough();
    const { calls, first } = handle(storageWith(uploader), stream);

    stream.write("partial");
    await settle();
    stream.destroy(reason);
    await first;
    await settle();

    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].error.message,
      reason ? "broken input" : "Upload interrupted",
    );
    assert.equal(uploader.uploads[0].stream.destroyed, true);
  }
});

test("an error of the upload stream fails once", async () => {
  const uploader = fakeUploader(succeed);
  const stream = new PassThrough();
  const { calls, first } = handle(storageWith(uploader), stream);

  stream.write("partial");
  await settle();
  uploader.uploads[0].stream.destroy(new Error("socket hang up"));
  await first;
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].error.message, "socket hang up");
});

test("removal deletes by public id and invalidates the CDN copy", async () => {
  const uploader = fakeUploader();
  const storage = storageWith(uploader);
  const remove = (file) =>
    new Promise((resolve) => storage._removeFile({}, file, resolve));

  assert.equal(await remove({ filename: "folder/id" }), null);
  assert.deepEqual(uploader.destroyed, [
    { publicId: "folder/id", options: { invalidate: true } },
  ]);

  const failure = new Error("not removed");

  uploader.destroy = (_id, _options, callback) => callback(failure);
  assert.equal(await remove({ filename: "folder/id" }), failure);
});

// --- Behind multer and Express -------------------------------------------------

async function serverWith(t, uploader) {
  const app = express();
  const outcomes = [];
  const upload = multer({
    storage: storageWith(uploader),
    limits: { fileSize: 1024, files: 1 },
  });

  app.post("/", upload.single("image"), uploadErrors, (req, res) => {
    outcomes.push("stored");
    res.json({ path: req.file.path, size: req.file.size });
  });
  app.use((error, _req, res, _next) => {
    outcomes.push("failed");
    res.status(500).json({ failed: true });
  });

  const server = app.listen(0, "127.0.0.1");

  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  return { port: server.address().port, outcomes };
}

async function post(port, sizes) {
  const form = new FormData();

  for (const size of sizes) {
    form.append("image", new Blob([Buffer.alloc(size, 1)]), "photo.png");
  }

  const response = await fetch(`http://127.0.0.1:${port}/`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(5_000),
  });

  return { status: response.status, body: await response.json() };
}

test("the limit accepts the exact size; 413 and 400 remove what was stored", async (t) => {
  const uploader = fakeUploader(succeed);
  const { port } = await serverWith(t, uploader);
  const accepted = await post(port, [1024]);

  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.size, 1024);

  assert.deepEqual(await post(port, [1025]), {
    status: 413,
    body: { error: "File too large" },
  });
  assert.deepEqual(await post(port, [10, 10]), {
    status: 400,
    body: { error: "Invalid file upload" },
  });
  assert.deepEqual(
    uploader.destroyed.map(({ publicId }) => publicId),
    uploader.uploads.slice(1).map(({ options }) => options.public_id),
  );
});

test("a Cloudinary failure in the middle of a request still answers", async (t) => {
  const uploader = fakeUploader((upload) =>
    upload.callback({ message: "Invalid image file", http_code: 400 }),
  );
  const { port } = await serverWith(t, uploader);

  assert.deepEqual(await post(port, [512]), {
    status: 500,
    body: { failed: true },
  });
});

test("a client that leaves during the upload does not hold the request", async (t) => {
  const uploader = fakeUploader(succeed);
  const { port, outcomes } = await serverWith(t, uploader);
  const request = http.request({
    port,
    host: "127.0.0.1",
    method: "POST",
    headers: {
      "Content-Type": "multipart/form-data; boundary=edge",
      "Content-Length": "900",
    },
  });

  request.on("error", () => undefined);
  request.write(
    '--edge\r\nContent-Disposition: form-data; name="image"; ' +
      'filename="photo.png"\r\nContent-Type: image/png\r\n\r\npartial data',
  );

  while (!uploader.uploads[0]?.bytes) {
    await settle();
  }

  request.destroy();

  while (outcomes.length === 0) {
    await settle();
  }

  await settle();
  assert.deepEqual(outcomes, ["failed"]);
  assert.equal(uploader.uploads[0].stream.destroyed, true);
});
