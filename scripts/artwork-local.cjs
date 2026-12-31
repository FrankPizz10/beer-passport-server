// Isolated, foreground P1 stack. Never adopts shared services or deletes volumes.
const { spawn, spawnSync } = require('node:child_process');
const { randomBytes, createHash, createHmac, pbkdf2Sync } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { Client } = require('pg');
const sharp = require('sharp');
const { startupCandidates } = require('./artwork-startup-recovery.cjs');
const root = path.resolve(__dirname, '..');
const hex = n => randomBytes(n).toString('hex');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const sensitiveValues = new Set();
// PostgreSQL accepts SCRAM verifiers as password values. Keep the plaintext
// generated for local role logins out of SQL statements and server logs.
function roleVerifier(password) {
  const salt = randomBytes(16);
  const iterations = 4096;
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const hmac = value => createHmac('sha256', salted).update(value).digest();
  const storedKey = createHash('sha256').update(hmac('Client Key')).digest('base64');
  const serverKey = hmac('Server Key').toString('base64');
  const verifier =
    'SCRAM-SHA-256$' +
    iterations +
    ':' +
    salt.toString('base64') +
    '$' +
    storedKey +
    ':' +
    serverKey;
  sensitiveValues.add(verifier);
  return verifier;
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const [mode = 'verify', ...extra] = process.argv.slice(2);
if (!['verify', 'serve'].includes(mode) || extra.length)
  throw new Error('Usage: node scripts/artwork-local.cjs verify|serve');
if (mode === 'serve' && !process.env.BP_ARTWORK_TEST_PASSWORD)
  throw new Error('Set BP_ARTWORK_TEST_PASSWORD for the synthetic local accounts');
const credentials = {
  pg: hex(24),
  runtime: hex(24),
  admin: hex(24),
  viewer: hex(24),
  access: hex(12),
  secret: hex(24),
  password: mode === 'serve' ? process.env.BP_ARTWORK_TEST_PASSWORD : hex(16),
};
if (credentials.password.length < 12)
  throw new Error('Use a local password of at least 12 characters');
const dockerBase = Object.fromEntries(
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
);
let dir,
  state,
  env,
  dockerEnv,
  tokens = {},
  children = [],
  owned = false;
let stopping = false;
let finishServing;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    stopping = true;
    if (finishServing) finishServing();
  });
}
const run = (cmd, args, options = {}) => {
  const r = spawnSync(cmd, args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: dockerBase,
    ...options,
  });
  if (r.error || r.status !== 0) throw new Error(cmd + ' failed (' + (r.status ?? 'launch') + ')');
  return (r.stdout || '').trim();
};
const compose = (...args) =>
  run(
    'docker',
    [
      'compose',
      '-f',
      path.join(root, 'docker-compose.artwork-integrated.yml'),
      '-p',
      state.project,
      ...args,
    ],
    { env: dockerEnv },
  );
const resources = () =>
  ['ps', 'volume', 'network'].map((kind, i) =>
    run('docker', [
      ...(i ? [kind, 'ls', '-q'] : ['ps', '-aq']),
      '--filter',
      'label=com.docker.compose.project=' + state.project,
    ])
      .split('\n')
      .filter(Boolean),
  );
const ids = () =>
  run('docker', [
    'ps',
    '-aq',
    '--no-trunc',
    '--filter',
    'label=com.docker.compose.project=' + state.project,
  ])
    .split('\n')
    .filter(Boolean)
    .sort();
const save = () => {
  const temporary = path.join(dir, 'state-' + hex(8) + '.tmp');
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600, flag: 'wx' });
  fs.renameSync(temporary, path.join(dir, 'state.json'));
};
function provisionSql(input) {
  return run(
    'docker',
    [
      'compose',
      '-f',
      path.join(root, 'docker-compose.artwork-integrated.yml'),
      '-p',
      state.project,
      'exec',
      '-T',
      'postgres',
      'psql',
      '-q',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      'postgres',
      '-d',
      'beerpassport',
    ],
    { input, env: dockerEnv },
  );
}
const sqlFile = name => fs.readFileSync(path.join(root, 'server/db', name), 'utf8');
const listenFree = port =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', () => reject(new Error('Port ' + port + ' is occupied; preserve its owner')));
    s.listen(port, '127.0.0.1', () => s.close(resolve));
  });
function child(cmd, args, extra = {}) {
  const p = spawn(cmd, args, { cwd: dir, env, stdio: 'ignore', ...extra });
  children.push(p);
  p.on('error', () => {});
  return p;
}
async function ready(url, p) {
  for (let n = 0; n < 120; n++) {
    if (stopping) throw new Error('P1 shutdown requested');
    if (p && (p.exitCode !== null || p.signalCode))
      throw new Error('Local child exited before readiness');
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(1000) })).ok) return;
    } catch {}
    await delay(1000);
  }
  throw new Error('Readiness timed out: ' + new URL(url).origin);
}
async function stopChild(p) {
  if (p.exitCode !== null || p.signalCode || !p.pid) return;
  await new Promise(resolve => {
    const timer = setTimeout(() => p.kill('SIGKILL'), 10000);
    p.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    p.kill('SIGTERM');
  });
}
async function setup() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beerpassport-artwork-p1-'));
  const directory = fs.lstatSync(dir);
  if (!directory.isDirectory() || directory.uid !== process.getuid() || directory.mode & 0o077)
    throw new Error('Private, owned P1 directory required');
  state = {
    root,
    project: 'bp-artwork-p1-' + hex(8),
    containerIds: [],
  };
  save();
  const port = (name, fallback) => {
    const n = Number(process.env[name] || fallback);
    if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new Error('Invalid ' + name);
    return n;
  };
  const ports = {
    pg: port('BP_ARTWORK_PG_PORT', 55432),
    storage: port('ARTWORK_STORAGE_PORT', 19002),
    api: port('BP_ARTWORK_API_PORT', 3300),
    auth: port('BP_ARTWORK_AUTH_PORT', 9199),
    hub: port('BP_ARTWORK_HUB_PORT', 14400),
    logging: port('BP_ARTWORK_LOG_PORT', 14500),
    browser: port('BP_ARTWORK_BROWSER_PORT', 13001),
  };
  if (!ports || new Set(Object.values(ports)).size !== 7) throw new Error('Ports must be distinct');
  state.ports = ports;
  if (!state.adminOrigin)
    state.adminOrigin = process.env.BP_ARTWORK_ADMIN_ORIGIN || 'http://127.0.0.1:3001';
  save();
  for (const p of Object.values(ports)) await listenFree(p);
  dockerEnv = {
    ...dockerBase,
    BP_ARTWORK_PG_PASSWORD: credentials.pg,
    BP_ARTWORK_PG_PORT: String(ports.pg),
    ARTWORK_STORAGE_PORT: String(ports.storage),
    ARTWORK_STORAGE_ACCESS_KEY: credentials.access,
    ARTWORK_STORAGE_SECRET_KEY: credentials.secret,
  };
  if (resources().some(r => r.length)) throw new Error('Project collision');
  let actual;
  try {
    compose('up', '-d', '--no-recreate', '--wait', '--wait-timeout', '120');
    actual = ids();
    if (actual.length !== 2) throw new Error('Unexpected container identities');
  } catch (error) {
    // Compose may have created resources before returning an error. Labels and
    // names are useful for inspection, but cannot establish ownership.
    try {
      state.startupRecovery = startupCandidates(state.project, resources());
    } catch {
      state.startupRecovery = { ownership: 'unverified', inspection: 'unavailable' };
    }
    try {
      save();
    } catch {
      console.error('Could not save startup diagnostics.');
    }
    console.error('Startup resources preserved for inspection. Project: ' + state.project);
    throw error;
  }
  state.containerIds = actual;
  owned = true;
  save();
  const url = (user, password) => {
    const connection = new URL('postgresql://127.0.0.1:' + ports.pg + '/beerpassport');
    connection.username = user;
    connection.password = password;
    return connection.toString();
  };
  const clean = {
    PATH: process.env.PATH,
    HOME: dir,
    TMPDIR: dir,
    XDG_CONFIG_HOME: path.join(dir, 'config'),
    CI: 'true',
    FIREBASE_CLI_DISABLE_UPDATE_CHECK: '1',
  };
  env = {
    ...clean,
    ENVIRONMENT: 'LOCAL_ARTWORK',
    PORT: String(ports.api),
    DATABASE_URL: url('beerpassport_server_runtime', credentials.runtime),
    DATABASE_URL_ARTWORK_ADMIN: url('beerpassport_artwork_admin', credentials.admin),
    FIREBASE_PROJECT_ID: 'demo-beerpassport-artwork',
    FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:' + ports.auth,
    ADMIN_OWNER_UID: 'p1-owner',
    ARTWORK_STORAGE_MODE: 'local',
    ARTWORK_STORAGE_BUCKET: 'beerpassport-artwork-local-p1',
    ARTWORK_STORAGE_REGION: 'us-east-1',
    ARTWORK_STORAGE_ACCESS_KEY: credentials.access,
    ARTWORK_STORAGE_SECRET_KEY: credentials.secret,
    ARTWORK_STORAGE_ENDPOINT: 'http://127.0.0.1:' + ports.storage,
    ARTWORK_STORAGE_SIGNING_ENDPOINT: 'http://127.0.0.1:' + ports.storage,
    ARTWORK_STORAGE_CORS_ORIGIN: state.adminOrigin,
    ARTWORK_STORAGE_CORS_ADDITIONAL_ORIGINS: 'http://127.0.0.1:' + ports.browser,
    ARTWORK_REVIEWED_POLICIES_FILE: path.join(dir, 'policies.json'),
  };
  if (!fs.existsSync(path.join(root, 'dist/src/index.js')))
    throw new Error('Build the server first');
  if (!state.provisioned) {
    run(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
      env: { ...clean, DATABASE_URL: url('postgres', credentials.pg) },
    });
    provisionSql(sqlFile('server-runtime-role-bootstrap.sql'));
    provisionSql(sqlFile('artwork-admin-role-bootstrap.sql'));
    provisionSql(sqlFile('server-runtime-role.sql'));
    provisionSql(sqlFile('artwork-admin-role.sql'));
    // The optional Admin API uses a separate read-only session/catalog login.
    provisionSql(
      'CREATE ROLE beerpassport_p1_admin_viewer LOGIN NOSUPERUSER NOCREATEDB ' +
        'NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;' +
        'GRANT CONNECT ON DATABASE beerpassport TO beerpassport_p1_admin_viewer;' +
        'GRANT USAGE ON SCHEMA public TO beerpassport_p1_admin_viewer;' +
        'GRANT SELECT (id, uid, email, user_name) ON users TO beerpassport_p1_admin_viewer;' +
        'GRANT SELECT (uid) ON admin_access_grants TO beerpassport_p1_admin_viewer;' +
        'GRANT SELECT ON beers, breweries, categories, styles, collections TO beerpassport_p1_admin_viewer;',
    );
    // Bind verifiers through the PostgreSQL client. Plaintext stays in memory.
    const owner = new Client({ connectionString: url('postgres', credentials.pg) });
    await owner.connect();
    try {
      for (const [role, credential] of [
        ['beerpassport_server_runtime', credentials.runtime],
        ['beerpassport_artwork_admin', credentials.admin],
        ['beerpassport_p1_admin_viewer', credentials.viewer],
      ]) {
        const result = await owner.query(
          "SELECT format('ALTER ROLE %I PASSWORD %L', $1::text, $2::text) AS statement",
          [role, roleVerifier(credential)],
        );
        await owner.query(result.rows[0].statement);
      }
    } finally {
      await owner.end();
    }
    const db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: url('postgres', credentials.pg) }),
    });
    try {
      await db.users.createMany({
        data: ['owner', 'admin', 'user'].map(name => ({
          uid: 'p1-' + name,
          email: name + '@artwork.test',
          user_name: 'p1-' + name,
          age: 25,
        })),
      });
      await db.admin_access_grants.create({
        data: { uid: 'p1-admin', granted_by_uid: 'p1-owner' },
      });
      const beer = await db.beers.create({ data: { name: 'P1 synthetic beer' } });
      const collection = await db.collections.create({
        data: {
          name: 'P1 synthetic collection',
          difficulty: 1,
          description: 'Synthetic local verification',
        },
      });
      const user = await db.users.findUniqueOrThrow({ where: { uid: 'p1-user' } });
      await db.user_badges.create({
        data: {
          user_id: user.id,
          collection_id: collection.id,
          progress: 1,
          earned: true,
          earned_at: new Date(),
        },
      });
      state.beer = beer.id;
    } finally {
      await db.$disconnect();
    }
    state.provisioned = true;
    save();
  }
  for (const [connectionString, file] of [
    [env.DATABASE_URL, 'verify-server-runtime-role.sql'],
    [env.DATABASE_URL_ARTWORK_ADMIN, 'verify-artwork-admin-role.sql'],
  ]) {
    const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
    try {
      await db.$executeRawUnsafe(sqlFile(file));
    } finally {
      await db.$disconnect();
    }
  }
  if (!state.policy) {
    const variants = {},
      submissions = {};
    for (const [theme, color] of [
      ['day', '#b07718'],
      ['night', '#26385e'],
    ]) {
      const bytes = await sharp({
        create: { width: 256, height: 192, channels: 3, background: color },
      })
        .png()
        .toBuffer();
      const sha256 = hash(bytes);
      const entry = {
        asset_id: 'sha256:' + sha256,
        relative_path: theme + '.png',
        file_name: theme + '.png',
        byte_size: bytes.length,
        format: 'png',
        width: 256,
        height: 192,
        alpha_channel: false,
        transparent_pixels: false,
        sha256,
        candidate_role: 'scene',
        variant_theme: theme,
        kind: 'individual',
        proposed_slot: 'global.scene.default',
        group_id: null,
        provenance: { source_id: 'p1-synthetic-' + theme, source_url: null },
        rights_status: 'owned',
        status: 'approved',
        notes: null,
      };
      variants[theme] = {
        sha256,
        sourceId: entry.provenance.source_id,
        slot: 'global.scene.default',
      };
      submissions[theme] = { entry, base64: bytes.toString('base64') };
    }
    const policy = {
      artwork: {
        identity: 'p1-synthetic-scene',
        title: 'P1 synthetic scene',
        role: 'scene',
        provenance: { kind: 'owner_confirmed', sourceId: 'p1-generated-fixture', sourceUrl: null },
        variants,
      },
      slots: { 'global.scene.default': { role: 'scene', width: 64, height: 48, fit: 'contain' } },
    };
    const hero = structuredClone(policy);
    hero.artwork.identity = 'p1-synthetic-hero';
    hero.artwork.title = 'P1 synthetic hero';
    hero.artwork.provenance.sourceId = 'p1-generated-hero';
    hero.slots = { 'home.hero': { ...policy.slots['global.scene.default'] } };
    const heroSubmissions = structuredClone(submissions);
    for (const theme of ['day', 'night']) {
      hero.artwork.variants[theme].slot = 'home.hero';
      heroSubmissions[theme].entry.proposed_slot = 'home.hero';
    }
    const registry = Buffer.from(JSON.stringify([policy, hero]));
    fs.writeFileSync(env.ARTWORK_REVIEWED_POLICIES_FILE, registry, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'submissions.json'), JSON.stringify(submissions), {
      mode: 0o600,
    });
    fs.writeFileSync(path.join(dir, 'hero-submissions.json'), JSON.stringify(heroSubmissions), {
      mode: 0o600,
    });
    state.policy = hash(JSON.stringify(policy));
    state.heroPolicy = hash(JSON.stringify(hero));
    state.registryHash = hash(registry);
    save();
  }
  env.ARTWORK_REVIEWED_POLICIES_SHA256 = hash(fs.readFileSync(env.ARTWORK_REVIEWED_POLICIES_FILE));
  if (state.registryHash && state.registryHash !== env.ARTWORK_REVIEWED_POLICIES_SHA256)
    throw new Error('Synthetic policy registry changed; preserving the stack');
  fs.writeFileSync(
    path.join(dir, 'firebase.json'),
    JSON.stringify({
      emulators: {
        auth: { host: '127.0.0.1', port: ports.auth },
        hub: { host: '127.0.0.1', port: ports.hub },
        logging: { host: '127.0.0.1', port: ports.logging },
        ui: { enabled: false },
        singleProjectMode: true,
      },
    }),
    { mode: 0o600 },
  );
  const storageEnv = Object.fromEntries(
    Object.entries(env).filter(
      ([key]) =>
        key.startsWith('ARTWORK_STORAGE_') || key === 'PATH' || key === 'HOME' || key === 'TMPDIR',
    ),
  );
  run(process.execPath, [path.join(root, 'dist/src/Artwork/initStorage.js')], {
    cwd: dir,
    env: storageEnv,
  });
  const auth = child(
    'firebase',
    [
      'emulators:start',
      '--only',
      'auth',
      '--project',
      env.FIREBASE_PROJECT_ID,
      '--config',
      path.join(dir, 'firebase.json'),
      '--non-interactive',
    ],
    { env: clean },
  );
  await ready(
    'http://127.0.0.1:' +
      ports.auth +
      '/emulator/v1/projects/' +
      env.FIREBASE_PROJECT_ID +
      '/config',
    auth,
  );
  // The SDK is explicitly bound to the local emulator before initialization.
  process.env.FIREBASE_AUTH_EMULATOR_HOST = env.FIREBASE_AUTH_EMULATOR_HOST;
  const firebase = require('firebase-admin');
  firebase.initializeApp({ projectId: env.FIREBASE_PROJECT_ID });
  try {
    for (const name of ['owner', 'admin', 'user']) {
      const uid = 'p1-' + name;
      try {
        await firebase.auth().getUser(uid);
      } catch (e) {
        if (e.code !== 'auth/user-not-found') throw e;
        await firebase
          .auth()
          .createUser({ uid, email: name + '@artwork.test', password: credentials.password });
      }
      // Mint emulator-only custom tokens in memory for the acceptance requests.
      const customToken = await firebase.auth().createCustomToken(uid);
      const exchange = new URL(
        'http://127.0.0.1:' +
          ports.auth +
          '/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken',
      );
      exchange.searchParams.set('key', env.FIREBASE_PROJECT_ID);
      const response = await fetch(exchange, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: customToken, returnSecureToken: true }),
      });
      if (!response.ok) throw new Error('Local emulator identity exchange failed');
      tokens[name] = (await response.json()).idToken;
    }
  } finally {
    await firebase.app().delete();
  }
  const api = child(process.execPath, [path.join(root, 'dist/src/index.js')]);
  await ready('http://127.0.0.1:' + ports.api + '/health', api);
}
async function main() {
  try {
    await setup();
    if (stopping) throw new Error('P1 shutdown requested');
    console.log('Isolated P1 stack ready. State directory: ' + dir);
    console.log(
      'API http://127.0.0.1:' +
        state.ports.api +
        '  Auth 127.0.0.1:' +
        state.ports.auth +
        '  Storage http://127.0.0.1:' +
        state.ports.storage,
    );
    await require('./artwork-local-verify.cjs')({ state, dir, env, compose, tokens });
    state.verified = true;
    save();
    if (process.env.BP_ARTWORK_BROWSER_VERIFY === '1' || process.env.BP_ARTWORK_ADMIN_ROOT) {
      const adminRoot = process.env.BP_ARTWORK_ADMIN_ROOT;
      if (!adminRoot) throw new Error('BP_ARTWORK_ADMIN_ROOT is required for Admin verification');
      const adminEnv = {
        ...dockerBase,
        TMPDIR: os.tmpdir(),
        NVM_DIR: process.env.NVM_DIR || path.join(os.homedir(), '.nvm'),
        BP_ARTWORK_VIEWER_PASSWORD: credentials.viewer,
        ...(process.env.BP_HUB_ROOT ? { BP_HUB_ROOT: process.env.BP_HUB_ROOT } : {}),
        ...(process.env.BP_ARTWORK_ADMIN_API_PORT
          ? { BP_ARTWORK_ADMIN_API_PORT: process.env.BP_ARTWORK_ADMIN_API_PORT }
          : {}),
      };
      const admin = child(
        process.execPath,
        [path.join(root, 'scripts/artwork-admin-local.cjs'), dir, adminRoot],
        { env: adminEnv },
      );
      await ready(state.adminOrigin, admin);
      console.log('Admin: ' + state.adminOrigin + '/admin/artwork');
      if (process.env.BP_ARTWORK_BROWSER_VERIFY === '1') {
        for (const account of ['owner', 'admin']) {
          for (const slot of ['hero', 'scene']) {
            const result = spawnSync(
              process.execPath,
              [path.join(root, 'scripts/artwork-admin-probe.cjs'), dir, account, slot],
              {
                cwd: root,
                encoding: 'utf8',
                env: {
                  PATH: process.env.PATH,
                  TMPDIR: os.tmpdir(),
                  BP_ARTWORK_TEST_PASSWORD: credentials.password,
                },
                timeout: 90000,
              },
            );
            if (result.status !== 0)
              throw new Error('Admin browser probe failed: ' + (result.stderr || '').trim());
            console.log(result.stdout.trim());
          }
        }
      }
    }
    if (mode === 'serve') {
      console.log('Press Ctrl-C to stop owned services. Metadata and volumes are retained.');
      if (!stopping)
        await new Promise(resolve => {
          finishServing = resolve;
        });
    }
  } finally {
    for (const p of children.reverse()) await stopChild(p);
    if (owned && state) {
      const actual = ids();
      if (JSON.stringify(actual) !== JSON.stringify([...state.containerIds].sort()))
        console.error('Container identities changed; preserving all containers.');
      else if (actual.length) compose('down'); // Keep named volumes. Remove only this run's containers.
    }
  }
}
main().catch(e => {
  let message = String(e.message);
  for (const value of [...Object.values(credentials), ...Object.values(tokens), ...sensitiveValues])
    if (typeof value === 'string' && value) message = message.split(value).join('[redacted]');
  console.error('P1 local setup failed: ' + message);
  console.error(
    (e.stack || '')
      .split('\n')
      .filter(line => /scripts\/artwork-local(?:-verify)?\.cjs:\d+:\d+/.test(line))
      .join('\n'),
    e.cause?.code || '',
  );
  if (dir) console.error('Preserved state: ' + dir);
  process.exitCode = 1;
});
