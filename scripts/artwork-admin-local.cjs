// Optional Admin UI and read-only Admin API for a running P1 stack.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const [directory, adminRoot] = process.argv.slice(2);
if (!directory || !adminRoot)
  throw new Error(
    'Usage: node scripts/artwork-admin-local.cjs <P1-state-directory> <admin-checkout>',
  );
const dir = fs.realpathSync(directory);
const root = fs.realpathSync(adminRoot);
if (
  path.dirname(dir) !== fs.realpathSync(os.tmpdir()) ||
  !path.basename(dir).startsWith('beerpassport-artwork-p1-')
)
  throw new Error('P1 state directory required');
const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
const origin = new URL(state.adminOrigin);
if (
  !state.verified ||
  !process.env.BP_ARTWORK_VIEWER_PASSWORD ||
  !/^bp-artwork-p1-[a-f0-9]{16}$/.test(state.project) ||
  origin.protocol !== 'http:' ||
  origin.hostname !== '127.0.0.1' ||
  !origin.port
)
  throw new Error('Verified P1 state with a loopback Admin origin required');
const hub =
  process.env.BP_HUB_ROOT || path.resolve(__dirname, '../../../ProjectHub/beer-passport-project');
function output(cmd, args, env) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', env: env || process.env });
  if (r.error || r.status !== 0) throw new Error(cmd + ' failed');
  return r.stdout.trim();
}
const runtime = JSON.parse(
  output(path.join(hub, 'bp'), ['runtime', 'admin'], {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NVM_DIR: process.env.NVM_DIR,
    BP_ADMIN_ROOT: root,
  }),
);
const bin = runtime.bin;
const node = path.join(bin, 'node');
const apiPort = Number(process.env.BP_ARTWORK_ADMIN_API_PORT || 14100);
if (
  !Number.isInteger(apiPort) ||
  apiPort < 1024 ||
  apiPort > 65535 ||
  apiPort === Number(origin.port)
)
  throw new Error('Invalid Admin API port');
const ids = output(
  'docker',
  ['ps', '-q', '--no-trunc', '--filter', 'label=com.docker.compose.project=' + state.project],
  Object.fromEntries(
    [
      'PATH',
      'HOME',
      'DOCKER_HOST',
      'DOCKER_CONTEXT',
      'DOCKER_CONFIG',
      'SSH_AUTH_SOCK',
      'SSL_CERT_FILE',
    ]
      .filter(key => process.env[key] !== undefined)
      .map(key => [key, process.env[key]]),
  ),
)
  .split('\n')
  .filter(Boolean)
  .sort();
if (JSON.stringify(ids) !== JSON.stringify([...state.containerIds].sort()))
  throw new Error('P1 containers are not running with the recorded identities');
const clean = {
  PATH: bin + ':' + process.env.PATH,
  HOME: dir,
  TMPDIR: dir,
  CI: 'true',
  LOCAL_ADMIN_DEV: 'true',
  ENVIRONMENT: 'LOCAL_ARTWORK',
  HOST: '127.0.0.1',
  FIREBASE_PROJECT_ID: 'demo-beerpassport-artwork',
  FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:' + state.ports.auth,
};
const apiEnv = {
  ...clean,
  PORT: String(apiPort),
  ADMIN_ORIGIN: origin.origin,
  ADMIN_OWNER_UID: 'p1-owner',
  DATABASE_URL:
    'postgresql://beerpassport_p1_admin_viewer:' +
    process.env.BP_ARTWORK_VIEWER_PASSWORD +
    '@127.0.0.1:' +
    state.ports.pg +
    '/beerpassport',
};
const webEnv = {
  ...clean,
  PORT: origin.port,
  BROWSER: 'none',
  DISABLE_ESLINT_PLUGIN: 'true',
  REACT_APP_ADMIN_API_URL: 'http://127.0.0.1:' + apiPort,
  REACT_APP_SERVER_URL: 'http://127.0.0.1:' + state.ports.api,
  REACT_APP_ARTWORK_STORAGE_ORIGINS: 'http://127.0.0.1:' + state.ports.storage,
  REACT_APP_USE_AUTH_EMULATOR: 'true',
  REACT_APP_AUTH_EMULATOR_URL: 'http://127.0.0.1:' + state.ports.auth,
  REACT_APP_PROJECT_ID: clean.FIREBASE_PROJECT_ID,
  REACT_APP_API_KEY: 'local',
  REACT_APP_AUTH_DOMAIN: 'demo-beerpassport-artwork.firebaseapp.com',
  REACT_APP_STORAGE_BUCKET: 'demo-beerpassport-artwork.appspot.com',
  REACT_APP_MESSAGE_SENDER_ID: '123456789',
  REACT_APP_APP_ID: '1:123456789:web:local',
};
const children = [];
let stopping = false;
let finishServing;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    stopping = true;
    if (finishServing) finishServing();
  });
}
const start = (args, env, cwd) => {
  const p = spawn(node, args, { env, cwd, stdio: 'ignore' });
  children.push(p);
  return p;
};
const free = port =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', () => reject(new Error('Port ' + port + ' is occupied')));
    s.listen(port, '127.0.0.1', () => s.close(resolve));
  });
async function main() {
  await free(apiPort);
  await free(Number(origin.port));
  if (!(await fetch('http://127.0.0.1:' + state.ports.api + '/health')).ok)
    throw new Error('P1 API unavailable');
  try {
    const api = start(
      [
        '-r',
        path.join(root, 'server/node_modules/ts-node/register/transpile-only'),
        path.join(root, 'server/src/index.ts'),
      ],
      { ...apiEnv, TS_NODE_PROJECT: path.join(root, 'server/tsconfig.json') },
      dir,
    );
    const web = start(
      [path.join(root, 'node_modules/react-scripts/bin/react-scripts.js'), 'start'],
      webEnv,
      root,
    );
    for (let i = 0; i < 120; i++) {
      if (stopping) throw new Error('Admin shutdown requested');
      if (api.exitCode !== null || web.exitCode !== null) throw new Error('Admin child exited');
      try {
        if (
          (await fetch('http://127.0.0.1:' + apiPort + '/admin-api/v1/health')).ok &&
          (await fetch(origin.origin)).ok
        )
          break;
      } catch {}
      if (i === 119) throw new Error('Admin readiness timed out');
      await new Promise(r => setTimeout(r, 1000));
    }
    console.log(
      'Admin ready at ' +
        origin.origin +
        '/admin/artwork. Press Ctrl-C to stop owned Admin processes.',
    );
    if (!stopping)
      await new Promise(resolve => {
        finishServing = resolve;
      });
  } finally {
    await Promise.all(
      children.map(
        p =>
          new Promise(resolve => {
            if (p.exitCode !== null || p.signalCode || !p.pid) return resolve();
            const timer = setTimeout(() => p.kill('SIGKILL'), 10000);
            p.once('exit', () => {
              clearTimeout(timer);
              resolve();
            });
            p.kill('SIGTERM');
          }),
      ),
    );
  }
}
main().catch(e => {
  console.error(e.message);
  process.exitCode = 1;
});
