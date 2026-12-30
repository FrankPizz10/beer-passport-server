// Disposable, independently owned PostgreSQL and RustFS. Never adopts a service.
const { spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const net = require('node:net');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const tag = randomBytes(8).toString('hex');
const project = `bp-ingest-${tag}`;
const pg = `bp-ingest-pg-${tag}`;
const label = 'beerpassport.artwork.ingest';
let env;
function run(cmd, args, capture = false) {
  const r = spawnSync(cmd, args, {
    cwd: root,
    env: env || process.env,
    encoding: 'utf8',
    stdio: capture ? 'pipe' : 'inherit',
  });
  if (r.error || r.status !== 0) throw new Error(`${cmd} failed (${r.status ?? 'launch'})`);
  return capture ? r.stdout.trim() : '';
}
const compose = (...args) =>
  run('docker', ['compose', '-f', 'docker-compose.artwork.yml', '-p', project, ...args]);
const port = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function main() {
  const storagePort = await port();
  env = {
    ...process.env,
    ARTWORK_INGEST_RUN: tag,
    ARTWORK_INGEST_LIVE: '1',
    ARTWORK_STORAGE_MODE: 'local',
    ARTWORK_STORAGE_BUCKET: 'beerpassport-artwork-local-test',
    ARTWORK_STORAGE_REGION: 'us-east-1',
    ARTWORK_STORAGE_PORT: String(storagePort),
    ARTWORK_STORAGE_ENDPOINT: `http://127.0.0.1:${storagePort}`,
    ARTWORK_STORAGE_SIGNING_ENDPOINT: `http://127.0.0.1:${storagePort}`,
    ARTWORK_STORAGE_ACCESS_KEY: randomBytes(12).toString('hex'),
    ARTWORK_STORAGE_SECRET_KEY: randomBytes(24).toString('hex'),
  };
  for (const args of [
    ['ps', '-aq'],
    ['volume', 'ls', '-q'],
    ['network', 'ls', '-q'],
  ]) {
    if (run('docker', [...args, '--filter', `label=com.docker.compose.project=${project}`], true))
      throw new Error('Existing Compose resources');
  }
  if (run('docker', ['ps', '-aq', '--filter', `name=^/${pg}$`], true))
    throw new Error('Existing PostgreSQL container');
  // Pass the disposable credential in the child environment, never argv.
  env.POSTGRES_PASSWORD = randomBytes(24).toString('hex');
  let composeStarted = false,
    pgStarted = false;
  try {
    run(
      'docker',
      [
        'run',
        '-d',
        '--rm',
        '--name',
        pg,
        '--label',
        `${label}=${tag}`,
        '-p',
        '127.0.0.1::5432',
        '-e',
        'POSTGRES_USER=artwork_test',
        '-e',
        'POSTGRES_PASSWORD',
        '-e',
        `POSTGRES_DB=artwork_ingest_${tag}`,
        'postgres:16-alpine',
      ],
      true,
    );
    pgStarted = true;
    const mapped = run('docker', ['port', pg, '5432/tcp'], true);
    const match = /^127\.0\.0\.1:(\d+)$/.exec(mapped);
    if (!match) throw new Error('Unexpected PostgreSQL binding');
    env.DATABASE_URL = `postgresql://artwork_test:${env.POSTGRES_PASSWORD}@127.0.0.1:${match[1]}/artwork_ingest_${tag}`;
    let ready = false;
    for (let i = 0; i < 60; i++) {
      const r = spawnSync(
        'docker',
        ['exec', pg, 'pg_isready', '-U', 'artwork_test', '-d', `artwork_ingest_${tag}`],
        { env, stdio: 'ignore' },
      );
      if (r.status === 0) {
        ready = true;
        break;
      }
      await delay(1000);
    }
    if (!ready) throw new Error('PostgreSQL readiness timed out');
    composeStarted = true;
    compose('up', '-d', '--wait', '--wait-timeout', '120');
    run(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy']);
    run(process.execPath, [
      'node_modules/jest/bin/jest.js',
      'test/Artwork/ingestion.live.test.ts',
      'test/Artwork/review.live.test.ts',
      'test/Artwork/currentAssignment.live.test.ts',
      'test/Artwork/resolver.live.test.ts',
      '--runInBand',
    ]);
  } finally {
    try {
      if (composeStarted) compose('down', '--volumes', '--remove-orphans');
    } finally {
      if (pgStarted) {
        const owner = run(
          'docker',
          ['inspect', '--format', `{{ index .Config.Labels "${label}" }}`, pg],
          true,
        );
        if (owner !== tag) throw new Error('PostgreSQL ownership changed; preserving container');
        run('docker', ['rm', '-f', pg], true);
      }
    }
  }
}
main().catch(e => {
  console.error(e.message);
  process.exitCode = 1;
});
