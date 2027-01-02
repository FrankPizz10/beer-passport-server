// Compare a disposable, migrated PostgreSQL database with the canonical schema.
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

// Prisma cannot represent these SQL-managed GIN indexes. Match the entire
// generated script, so any additional difference fails verification.
const expectedSql = [
  'DROP INDEX "beers_name_trgm_idx";',
  'DROP INDEX "beers_search_vector_idx";',
  'DROP INDEX "breweries_name_trgm_idx";',
].join('\n');

function assertDisposable(env) {
  let url;
  try { url = new URL(env.DATABASE_URL); } catch { /* rejected below */ }
  if (env.PRISMA_SCHEMA_VERIFY_DISPOSABLE !== '1' || !url ||
      url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' ||
      url.username !== 'postgres' || url.password !== 'disposable' ||
      url.pathname !== '/beerpassport' || !url.port ||
      url.search !== '?schema=public' || url.hash) {
    throw new Error('Schema verification requires the explicitly marked disposable loopback database');
  }
}

function verifyDatabaseSchema(env = process.env, schema = 'prisma/schema.prisma') {
  assertDisposable(env);
  const result = spawnSync(process.execPath, [
    path.join(root, 'node_modules/prisma/build/index.js'),
    'migrate', 'diff', '--from-config-datasource', '--to-schema', schema,
    '--script', '--exit-code',
  ], { cwd: root, env: { ...env, NO_COLOR: '1' }, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  if (result.error || result.status === null || ![0, 2].includes(result.status)) {
    throw new Error(`Prisma schema comparison failed: ${result.error?.message || result.stderr || 'unknown error'}`);
  }
  const sql = result.stdout.split(/\r?\n/).map(line => line.trim())
    .filter(line => line && !line.startsWith('--')).join('\n');
  if (result.status !== 2 || sql !== expectedSql) {
    throw new Error(`Unexpected Prisma schema drift:\n${result.stdout || '(empty diff)'}`);
  }
}

if (require.main === module) {
  try {
    verifyDatabaseSchema();
    console.log('Migrated database matches Prisma schema, with three verified SQL-managed GIN indexes.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { assertDisposable, verifyDatabaseSchema };
