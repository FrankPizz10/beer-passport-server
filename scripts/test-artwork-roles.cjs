// Run only against a new, uniquely owned disposable PostgreSQL container.
const { spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const tag = 'bp-artwork-roles-' + randomBytes(8).toString('hex');
const password = () => randomBytes(24).toString('hex');
const passwords = { postgres: password(), runtime: password(), admin: password() };
let container;
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
  if (result.error || result.status !== 0) throw new Error(command + ' failed');
  return (result.stdout || '').trim();
}
function sql(text, user = 'postgres') {
  run(
    'docker',
    [
      'exec',
      '-i',
      container,
      'psql',
      '-q',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      user,
      '-d',
      'beerpassport',
    ],
    { input: text },
  );
}
function file(name) {
  return fs.readFileSync(path.join(root, 'server/db', name), 'utf8');
}
try {
  container = run(
    'docker',
    [
      'run',
      '-d',
      '--rm',
      '--name',
      tag,
      '--label',
      'beerpassport.artwork.roles=' + tag,
      '-p',
      '127.0.0.1::5432',
      '-e',
      'POSTGRES_PASSWORD',
      '-e',
      'POSTGRES_DB=beerpassport',
      'postgres:16-alpine',
    ],
    { env: { ...process.env, POSTGRES_PASSWORD: passwords.postgres } },
  );
  let ready = false;
  for (let i = 0; i < 60; i++) {
    const r = spawnSync('docker', [
      'exec',
      container,
      'pg_isready',
      '-U',
      'postgres',
      '-d',
      'beerpassport',
    ]);
    if (r.status === 0) {
      ready = true;
      break;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
  if (!ready) throw new Error('Disposable PostgreSQL did not become ready');
  const binding = run('docker', ['port', container, '5432/tcp']);
  const port = /^127\.0\.0\.1:(\d+)$/.exec(binding)?.[1];
  if (!port || ['54329', '54339'].includes(port)) throw new Error('Unexpected port');
  const url = (user, pass) => `postgresql://${user}:${pass}@127.0.0.1:${port}/beerpassport`;
  const env = {
    ...process.env,
    DATABASE_URL: url('beerpassport_server_runtime', passwords.runtime),
    DATABASE_URL_ARTWORK_ADMIN: url('beerpassport_artwork_admin', passwords.admin),
    ARTWORK_ROLE_INVALID_URL: url('beerpassport_artwork_admin', password()),
    DATABASE_URL_ROLE_TEST_SETUP: url('postgres', passwords.postgres),
    ARTWORK_ROLE_LIVE: '1',
    ARTWORK_ROLE_TEST_RUN: tag,
  };
  run(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
    env: { ...env, DATABASE_URL: env.DATABASE_URL_ROLE_TEST_SETUP },
  });
  sql(file('server-runtime-role-bootstrap.sql'));
  sql(file('artwork-admin-role-bootstrap.sql'));
  sql(`ALTER ROLE beerpassport_server_runtime PASSWORD '${passwords.runtime}';`);
  sql(`ALTER ROLE beerpassport_artwork_admin PASSWORD '${passwords.admin}';`);
  sql(file('server-runtime-role.sql'));
  sql(file('artwork-admin-role.sql'));
  sql(file('verify-server-runtime-role.sql'), 'beerpassport_server_runtime');
  sql(file('verify-artwork-admin-role.sql'), 'beerpassport_artwork_admin');
  process.stdout.write('Disposable runtime and artwork admin privilege verifiers passed.\n');
  run(
    process.execPath,
    [
      'node_modules/jest/bin/jest.js',
      'test/Artwork/roles.live.test.ts',
      'test/Artwork/roles.invalidCredentials.live.test.ts',
      '--runInBand',
    ],
    { env, stdio: 'inherit' },
  );
} finally {
  if (container) {
    const owner = run('docker', [
      'inspect',
      '--format',
      '{{ index .Config.Labels "beerpassport.artwork.roles" }}',
      container,
    ]);
    if (owner !== tag) throw new Error('Container ownership changed; preserving it');
    run('docker', ['stop', container]);
  }
}
