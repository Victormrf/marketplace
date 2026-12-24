const { randomBytes } = require("node:crypto");

process.env.JWT_SECRET = randomBytes(32).toString("hex");

const test = require("node:test");
const assert = require("node:assert/strict");
const { Writable } = require("node:stream");
const jwt = require("jsonwebtoken");
const cloudinary = require("cloudinary").v2;

const { app } = require("../dist/server.js");
const {
  MAX_UPLOAD_FILE_BYTES,
  uploadParams,
} = require("../dist/config/multerConfig.js");
const { userRepository } = require("../dist/repositories/userRepository.js");
const { ProductService } = require("../dist/services/productService.js");
const { sellerService } = require("../dist/services/sellerService.js");

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ROUTES = [
  ["POST", "/products", "image"],
  ["PUT", "/products/11000000-0000-4000-8000-000000000001", "image"],
  ["POST", "/sellers", "logo"],
  ["PUT", "/sellers", "logo"],
];
const user = {
  id: "11000000-0000-4000-8000-0000000000aa",
  email: "seller@example.test",
  role: "SELLER",
  isActive: true,
};
const token = jwt.sign({ sub: user.id }, process.env.JWT_SECRET);
let uploads = [];
let removed = [];
let saved = [];
let server;
let base;

// No test reaches Cloudinary or PostgreSQL: both ends are replaced.
cloudinary.uploader.upload_stream = (options, callback) => {
  const upload = { options, bytes: 0 };

  uploads.push(upload);

  return new Writable({
    write(chunk, _encoding, done) {
      upload.bytes += chunk.length;
      done();
    },
    final(done) {
      done();
      callback(undefined, {
        secure_url: `https://images.example/${options.public_id}`,
        public_id: options.public_id,
        bytes: upload.bytes,
      });
    },
  });
};
cloudinary.uploader.destroy = (publicId, options, callback) => {
  removed.push(publicId);
  callback(undefined, { result: "ok" });
};
userRepository.findIdentity = async () => user;

async function record(...args) {
  saved.push(args);

  return { ok: true };
}

ProductService.prototype.createProduct = record;
ProductService.prototype.updateProduct = record;
sellerService.createSellerProfile = record;
sellerService.updateSellerProfile = record;

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.beforeEach(() => {
  uploads = [];
  removed = [];
  saved = [];
});

test.after(() => new Promise((resolve) => server.close(resolve)));

async function send(method, route, files) {
  const form = new FormData();

  for (const { field, bytes, name = "photo.png" } of files) {
    const content = new Blob([Buffer.alloc(bytes, 1)], { type: "image/png" });

    form.append(field, content, name);
  }

  const response = await fetch(base + route, {
    method,
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });

  return { status: response.status, body: await response.json() };
}

for (const [method, route, field] of ROUTES) {
  const name = `${method} ${route.split("/").slice(0, 2).join("/")}`;

  test(`${name}: a file above 5 MiB answers 413`, async () => {
    const answer = await send(method, route, [
      { field, bytes: MAX_UPLOAD_FILE_BYTES + 1 },
    ]);

    assert.deepEqual(answer, {
      status: 413,
      body: { error: "File too large" },
    });
    assert.equal(saved.length, 0);
    // The storage streams, so what was already sent is deleted afterwards.
    assert.equal(removed.length, uploads.length);
  });

  test(`${name}: two files or an unexpected field answer 400`, async () => {
    const expected = { status: 400, body: { error: "Invalid file upload" } };

    assert.deepEqual(
      await send(method, route, [
        { field, bytes: 10 },
        { field, bytes: 10 },
      ]),
      expected,
    );

    uploads = [];
    assert.deepEqual(
      await send(method, route, [{ field: "other", bytes: 10 }]),
      expected,
    );
    assert.equal(uploads.length, 0);
    assert.equal(saved.length, 0);
  });

  test(`${name}: an accepted file gets a random public id`, async () => {
    const answer = await send(method, route, [
      { field, bytes: 1024, name: "../secret name.png" },
    ]);

    assert.ok([200, 201].includes(answer.status), JSON.stringify(answer));
    assert.equal(uploads.length, 1);
    assert.match(uploads[0].options.public_id, UUID);
    assert.doesNotMatch(JSON.stringify(uploads[0].options), /secret|name\.png/);
    assert.deepEqual(uploads[0].options.allowed_formats, [
      "jpg",
      "jpeg",
      "png",
      "webp",
    ]);
    assert.equal(saved.length, 1);
  });
}

test("the public id is a new UUID on every upload", () => {
  const first = uploadParams("vmarket/products");
  const second = uploadParams("vmarket/products");

  assert.match(first.public_id, UUID);
  assert.notEqual(first.public_id, second.public_id);
  assert.equal(first.folder, "vmarket/products");
});
