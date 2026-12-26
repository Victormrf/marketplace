const { randomBytes } = require("node:crypto");

process.env.JWT_SECRET = randomBytes(32).toString("hex");

const test = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");

const { app } = require("../dist/server.js");
const { tokenSubjectIdentity } = require("../dist/middlewares/rateLimit.js");
const { userRepository } = require("../dist/repositories/userRepository.js");
const { sellerService } = require("../dist/services/sellerService.js");
const {
  SESSION_DURATION_SECONDS,
  cookieOptions,
} = require("../dist/utils/jwt.js");

const user = {
  id: "11000000-0000-4000-8000-0000000000bb",
  email: "buyer@example.test",
  role: "SELLER",
  isActive: true,
};
const password = randomBytes(12).toString("hex");
let server;
let base;

userRepository.findIdentity = async () => user;
userRepository.findForAuthentication = async () => ({
  ...user,
  password: await bcrypt.hash(password, 4),
});
sellerService.getSellerProfile = async () => ({ id: "profile" });

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => new Promise((resolve) => server.close(resolve)));

function signed(algorithm) {
  const secret = algorithm === "none" ? "" : process.env.JWT_SECRET;

  return jwt.sign({ sub: user.id }, secret, { algorithm, expiresIn: 60 });
}

async function statusWith(token) {
  const response = await fetch(`${base}/sellers`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  return response.status;
}

function rateLimitIdentity(token) {
  return tokenSubjectIdentity({ header: () => `Bearer ${token}` });
}

test("only HS256 tokens are accepted, by the API and by the rate limit", async () => {
  assert.equal(await statusWith(signed("HS256")), 200);
  assert.equal(rateLimitIdentity(signed("HS256")), `user:${user.id}`);

  for (const algorithm of ["HS384", "HS512", "none"]) {
    assert.equal(await statusWith(signed(algorithm)), 401, algorithm);
    assert.equal(rateLimitIdentity(signed(algorithm)), null, algorithm);
  }
});

test("the session cookie ends together with the token", async () => {
  const response = await fetch(`${base}/users/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: user.email, password }),
  });
  const cookie = response.headers.get("set-cookie");

  assert.equal(response.status, 200);

  const [, token] = cookie.match(/token=([^;]+)/);
  const [, maxAge] = cookie.match(/Max-Age=(\d+)/);
  const decoded = jwt.decode(token, { complete: true });

  assert.equal(decoded.header.alg, "HS256");
  assert.equal(decoded.payload.exp - decoded.payload.iat, 3600);
  assert.equal(Number(maxAge), 3600);
  assert.equal(SESSION_DURATION_SECONDS, 3600);
  assert.equal(cookieOptions().maxAge, 3_600_000);
  assert.deepEqual(Object.keys(decoded.payload).sort(), ["exp", "iat", "sub"]);
});
