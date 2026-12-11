const test = require('node:test');
const assert = require('node:assert/strict');
const {
  hashPassword,
  isSupportedHash,
  verifyPassword
} = require('../password-hash');

test('scrypt password hashes verify only the original password', async () => {
  const encoded = await hashPassword('local-only-test-password');

  assert.equal(isSupportedHash(encoded), true);
  assert.equal(await verifyPassword('local-only-test-password', encoded), true);
  assert.equal(await verifyPassword('a-different-password', encoded), false);
});

test('unsupported legacy hashes fail closed', async () => {
  assert.equal(isSupportedHash('unknown-legacy-format'), false);
  assert.equal(await verifyPassword('any-password', 'unknown-legacy-format'), false);
});

test('password hashing rejects empty and oversized values', async () => {
  await assert.rejects(hashPassword(''), TypeError);
  await assert.rejects(hashPassword('x'.repeat(1025)), TypeError);
});
