const test = require('node:test');
const assert = require('node:assert/strict');
const { validateEnvironment, buildActivity, run } = require('./riley-local-activity.cjs');

const env = {
  ENVIRONMENT: 'DEV',
  DATABASE_URL: 'postgresql://localhost/beerpassport_dev?schema=public',
  FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
  FIREBASE_PROJECT_ID: 'beerpassport-b31d8',
};

test('rejects nonlocal or nondevelopment targets', () => {
  validateEnvironment(env);
  for (const change of [
    { ENVIRONMENT: 'PROD' },
    { DATABASE_URL: 'postgresql://remote.example/beerpassport_dev' },
    { DATABASE_URL: 'postgresql://localhost/production' },
    { DATABASE_URL: 'postgresql://localhost/beerpassport_dev?host=remote' },
    { FIREBASE_AUTH_EMULATOR_HOST: 'remote.example:9099' },
    { FIREBASE_PROJECT_ID: 'other' },
  ]) assert.throws(() => validateEnvironment({ ...env, ...change }));
});

test('deduplicates beer logs and earns only complete collections', () => {
  const result = buildActivity(7, [
    { id: 1, beerIds: [10, 11, 11] },
    { id: 2, beerIds: [11, 12] },
  ]);
  assert.deepEqual(result.beers.map(b => b.beer_id), [10, 11, 12]);
  assert.ok(result.beers.every(b => b.user_id === 7));
  assert.equal(result.badges.length, 2);
});

test('identity mismatch prevents writes and preview never writes', async () => {
  let writes = 0;
  const db = {
    users: { findUnique: async () => ({ id: 7, email: 'riley@beerpassport.test', user_name: 'local_riley' }) },
    collections: { findMany: async () => [
      { id: 1, name: 'Local Fresh Finds', collection_beers: [{ beer_id: 1 }, { beer_id: 2 }] },
      { id: 2, name: 'Local Classic Styles', collection_beers: [{ beer_id: 3 }, { beer_id: 4 }] },
    ] },
    user_beers: { findMany: async () => [] },
    $transaction: async () => { writes++; },
  };
  await assert.rejects(run(db, { getUser: async () => ({ email: 'other' }) }, true));
  await run(db, { getUser: async () => ({ email: 'riley@beerpassport.test' }) }, false, () => {});
  assert.equal(writes, 0);
});
