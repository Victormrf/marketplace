const test = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcrypt");

// Generated with bcrypt 5.1.1, before the upgrade, for a test-only password.
const LEGACY_PASSWORD = "legacy-password-Ação-1";
const LEGACY_HASH =
  "$2b$10$13xfHPMiLxMQCoh4eaAKVujeCoxl1QL9I5Q5VKuzd7SR5lsni1./6";

test("the installed bcrypt is version 6", () => {
  assert.match(require("bcrypt/package.json").version, /^6\./);
});

test("a hash stored by bcrypt 5 is still accepted", async () => {
  assert.equal(await bcrypt.compare(LEGACY_PASSWORD, LEGACY_HASH), true);
  assert.equal(await bcrypt.compare("another-password", LEGACY_HASH), false);
});

test("new hashes keep the format and the cost of the stored ones", async () => {
  const hash = await bcrypt.hash(LEGACY_PASSWORD, 10);

  assert.match(hash, /^\$2b\$10\$/);
  assert.equal(bcrypt.getRounds(hash), bcrypt.getRounds(LEGACY_HASH));
  assert.equal(await bcrypt.compare(LEGACY_PASSWORD, hash), true);
});
