// Own a unique Compose project and volume for the duration of this test.
const { spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const net = require('node:net');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const project = `bp-artwork-test-${randomBytes(8).toString('hex')}`;
const origin = 'http://localhost:3001';
let env;

function run(command, args, capture = false) {
  const result = spawnSync(command, args, {
    cwd: root,
    env: env || process.env,
    encoding: 'utf8',
    stdio: capture ? 'pipe' : 'inherit',
  });
  if (result.error || result.status !== 0)
    throw new Error(`${command} failed (${result.status ?? 'launch'})`);
  return capture ? result.stdout.trim() : '';
}
const compose = (...args) =>
  run('docker', ['compose', '-f', 'docker-compose.artwork.yml', '-p', project, ...args]);
const unusedPort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });

async function main() {
  const port = await unusedPort();
  env = {
    ...process.env,
    ARTWORK_STORAGE_MODE: 'local',
    ARTWORK_STORAGE_BUCKET: 'beerpassport-artwork-local-test',
    ARTWORK_STORAGE_REGION: 'us-east-1',
    ARTWORK_STORAGE_PORT: String(port),
    ARTWORK_STORAGE_ENDPOINT: `http://localhost:${port}`,
    ARTWORK_STORAGE_SIGNING_ENDPOINT: `http://127.0.0.1:${port}`,
    ARTWORK_STORAGE_ACCESS_KEY: randomBytes(12).toString('hex'),
    ARTWORK_STORAGE_SECRET_KEY: randomBytes(24).toString('hex'),
    ARTWORK_STORAGE_LIVE: '1',
  };
  // Never adopt or remove an existing project, even on a name collision.
  for (const [kind, args] of [
    ['container', ['ps', '-aq']],
    ['volume', ['volume', 'ls', '-q']],
    ['network', ['network', 'ls', '-q']],
  ]) {
    if (run('docker', [...args, '--filter', `label=com.docker.compose.project=${project}`], true)) {
      throw new Error(`Refusing existing ${kind} resources`);
    }
  }
  const jest = pattern =>
    run(process.execPath, [
      'node_modules/jest/bin/jest.js',
      'test/Artwork/storage.live.test.ts',
      '--runInBand',
      '--testNamePattern',
      pattern,
    ]);
  try {
    compose('up', '-d', '--wait', '--wait-timeout', '120');
    jest('initializes');
    compose('restart');
    compose('up', '-d', '--no-recreate', '--wait', '--wait-timeout', '120');
    env.ARTWORK_STORAGE_PHASE = 'restarted';
    jest('retains');
  } finally {
    // Only this newly allocated project's disposable resources are removed.
    compose('down', '--volumes', '--remove-orphans');
  }
}
main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
