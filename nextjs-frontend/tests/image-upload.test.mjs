import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import ts from "typescript";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".ts")) {
      return {
        format: "module",
        source: ts.transpileModule(readFileSync(new URL(url), "utf8"), {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2020,
          },
        }).outputText,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { IMAGE_TOO_LARGE_MESSAGE, MAX_IMAGE_BYTES, imageSizeError } =
  await import("../lib/image-upload.ts");
const { ApiError, PAYLOAD_TOO_LARGE_MESSAGE, browserRequest } =
  await import("../lib/http.ts");

test("an image of up to 4 MB is accepted and a larger one refused", () => {
  assert.equal(MAX_IMAGE_BYTES, 4 * 1024 * 1024);

  for (const size of [0, 4_000_000, MAX_IMAGE_BYTES]) {
    assert.equal(imageSizeError({ size }), null);
  }

  assert.equal(
    imageSizeError({ size: MAX_IMAGE_BYTES + 1 }),
    IMAGE_TOO_LARGE_MESSAGE,
  );
  assert.match(IMAGE_TOO_LARGE_MESSAGE, /mais de 4 MB/);
});

test("a 413 without a usable JSON message gets one in Portuguese", async (t) => {
  let answer;

  t.mock.method(globalThis, "fetch", async () => answer());

  const cases = [
    ["Request Entity Too Large\n\nFUNCTION_PAYLOAD_TOO_LARGE", "text/plain"],
    ["<html><body>413</body></html>", "text/html"],
    ["not json", "application/json"],
    ["", undefined],
    ['{"error":{"code":"413"}}', "application/json"],
  ];

  for (const [body, type] of cases) {
    answer = () =>
      new Response(body, {
        status: 413,
        statusText: "Payload Too Large",
        headers: type ? { "Content-Type": type } : {},
      });

    await assert.rejects(
      browserRequest("/api/products", { method: "POST" }),
      (error) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.status, 413);
        assert.equal(error.message, PAYLOAD_TOO_LARGE_MESSAGE);
        return true;
      },
      body,
    );
  }
});

test("a 413 with a JSON message and other statuses keep their own message", async (t) => {
  let answer;

  t.mock.method(globalThis, "fetch", async () => answer());

  answer = () => Response.json({ error: "File too large" }, { status: 413 });
  await assert.rejects(browserRequest("/api/products"), {
    status: 413,
    message: "File too large",
  });

  answer = () =>
    new Response("<html>", { status: 502, statusText: "Bad Gateway" });
  await assert.rejects(browserRequest("/api/products"), {
    status: 502,
    message: "Bad Gateway",
  });
});
