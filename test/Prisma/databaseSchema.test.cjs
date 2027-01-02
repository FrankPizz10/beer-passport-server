const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { assertDisposable, verifyDatabaseSchema } = require('../../scripts/verify-prisma-database-schema.cjs');

test('rejects non-disposable database targets before running Prisma', () => {
  const env = {
    PRISMA_SCHEMA_VERIFY_DISPOSABLE: '1',
    DATABASE_URL: 'postgresql://postgres:disposable@127.0.0.1:5432/beerpassport?schema=public',
  };
  assert.doesNotThrow(() => assertDisposable(env));
  for (const url of [
    'postgresql://postgres:disposable@db.example.com:5432/beerpassport?schema=public',
    'postgresql://postgres:disposable@127.0.0.1:5432/production?schema=public',
    'postgresql://postgres:other@127.0.0.1:5432/beerpassport?schema=public',
  ]) {
    assert.throws(() => assertDisposable({ ...env, DATABASE_URL: url }), /disposable loopback/);
  }
  assert.throws(() => assertDisposable({ ...env, PRISMA_SCHEMA_VERIFY_DISPOSABLE: '' }), /disposable loopback/);
});

// Run only in the migration rehearsal, after the baseline database is ready.
test('missing database columns and enum values fail schema verification', {
  skip: process.env.PRISMA_SCHEMA_VERIFY_DISPOSABLE !== '1',
}, () => {
  assertDisposable(process.env);
  const source = fs.readFileSync(path.join(__dirname, '../../prisma/schema.prisma'), 'utf8');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-prisma-schema-probe-'));
  try {
    for (const [anchor, replacement, probe] of [
      ['model users {', 'model users {\n  a53_missing_probe String?', 'a53_missing_probe'],
      ['enum NotificationType {', 'enum NotificationType {\n  A53_DRIFT_PROBE', 'A53_DRIFT_PROBE'],
    ]) {
      assert.equal(source.split(anchor).length, 2, 'probe anchor must be unique');
      const file = path.join(dir, `${probe}.prisma`);
      fs.writeFileSync(file, source.replace(anchor, replacement));
      assert.throws(() => verifyDatabaseSchema(process.env, file), error =>
        error.message.startsWith('Unexpected Prisma schema drift:') && error.message.includes(probe));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
