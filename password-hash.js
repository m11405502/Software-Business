const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);
const COST = 16384;
const BLOCK_SIZE = 8;
const PARALLELIZATION = 1;
const SALT_BYTES = 16;
const KEY_BYTES = 64;
const MAX_PASSWORD_BYTES = 1024;
const MAX_MEMORY_BYTES = 32 * 1024 * 1024;

const DUMMY_SALT = crypto.randomBytes(SALT_BYTES);
const DUMMY_HASH = [
  'scrypt',
  COST,
  BLOCK_SIZE,
  PARALLELIZATION,
  DUMMY_SALT.toString('hex'),
  crypto.scryptSync(
    crypto.randomBytes(32),
    DUMMY_SALT,
    KEY_BYTES,
    {
      N: COST,
      r: BLOCK_SIZE,
      p: PARALLELIZATION,
      maxmem: MAX_MEMORY_BYTES
    }
  ).toString('hex')
].join('$');

function isSupportedHash(encodedHash) {
  if (typeof encodedHash !== 'string') return false;
  const match = /^scrypt\$16384\$8\$1\$([a-f0-9]{32})\$([a-f0-9]{128})$/i
    .exec(encodedHash);
  return Boolean(match);
}

async function hashPassword(password) {
  if (typeof password !== 'string' ||
      Buffer.byteLength(password, 'utf8') < 1 ||
      Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
    throw new TypeError('Password must be between 1 and 1024 UTF-8 bytes.');
  }

  const salt = crypto.randomBytes(SALT_BYTES);
  const key = await scrypt(password, salt, KEY_BYTES, {
    N: COST,
    r: BLOCK_SIZE,
    p: PARALLELIZATION,
    maxmem: MAX_MEMORY_BYTES
  });

  return [
    'scrypt',
    COST,
    BLOCK_SIZE,
    PARALLELIZATION,
    salt.toString('hex'),
    key.toString('hex')
  ].join('$');
}

async function verifyPassword(password, encodedHash) {
  if (typeof password !== 'string' ||
      Buffer.byteLength(password, 'utf8') < 1 ||
      Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES ||
      !isSupportedHash(encodedHash)) {
    return false;
  }

  const [, , , , saltHex, keyHex] = encodedHash.split('$');
  const expectedKey = Buffer.from(keyHex, 'hex');
  const actualKey = await scrypt(
    password,
    Buffer.from(saltHex, 'hex'),
    KEY_BYTES,
    {
      N: COST,
      r: BLOCK_SIZE,
      p: PARALLELIZATION,
      maxmem: MAX_MEMORY_BYTES
    }
  );

  return crypto.timingSafeEqual(actualKey, expectedKey);
}

async function performDummyVerification(password) {
  if (typeof password !== 'string' ||
      Buffer.byteLength(password, 'utf8') < 1 ||
      Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
    password = 'invalid-password-placeholder';
  }
  await verifyPassword(password, DUMMY_HASH);
}

module.exports = {
  hashPassword,
  isSupportedHash,
  performDummyVerification,
  verifyPassword
};
