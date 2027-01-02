// CI and local rehearsal. All writes target containers created and labelled here.
const { spawnSync } = require('node:child_process');
const { randomBytes, createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const [serverArg, adminArg] = process.argv.slice(2);
if (!serverArg || !adminArg) throw new Error('Usage: node run.cjs SERVER_ROOT ADMIN_ROOT');
const server = path.resolve(serverArg), admin = path.resolve(adminArg);
const previous = {
  server: process.env.BP_REHEARSAL_BASE_SERVER || 'c61f57070f7196aeb38fb55bcfea4678b7fef6e1',
  admin: process.env.BP_REHEARSAL_BASE_ADMIN || '27c6a49659bab8d061df109f416382a9e84251b5',
};
for (const sha of Object.values(previous)) if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Invalid baseline SHA');
const safeBaseline = Boolean(process.env.BP_REHEARSAL_BASE_ADMIN);
const tag = 'bp-a54-' + randomBytes(8).toString('hex');
const label = 'beerpassport.rehearsal';
const probes = __dirname;
const containers = [], images = [];
let network, temp;
function run(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
  if (r.error || r.status !== 0) {
    // Commands contain only synthetic credentials. Avoid printing environment values.
    throw new Error(`${cmd} failed (${r.status ?? 'execution error'}): ${(r.stderr || '').slice(-3000)}`);
  }
  return (r.stdout || '').trim();
}
const docker = (args, opts) => run('docker', args, opts);
const git = (root, args) => run('git', ['-C', root, ...args]);
function archive(root, revision, name) {
  const dir = path.join(temp, name), file = path.join(temp, name + '.tar');
  fs.mkdirSync(dir);
  git(root, ['archive', '--format=tar', `--output=${file}`, revision]);
  run('tar', ['-xf', file, '-C', dir]);
  return dir;
}
function build(name, context, file, revision) {
  const image = `${tag}-${name}`;
  console.log(`Building ${name} from ${revision}`);
  docker(['build', '--label', `${label}=${tag}`, '--label', `org.opencontainers.image.revision=${revision}`,
    '--build-arg', `VCS_REF=${revision}`, '-t', image, '-f', file, context]);
  images.push(image);
  console.log(`${name}: ${docker(['image', 'inspect', '--format', '{{.Id}}', image])}`);
  return image;
}
function start(name, image, args, command = []) {
  const id = docker(['run', '-d', '--name', `${tag}-${name}`, '--label', `${label}=${tag}`,
    '--network', network, '--network-alias', name, ...args, image, ...command]);
  containers.push(id);
  return id;
}
function sql(id, input, user = 'postgres', variables = []) {
  return docker(['exec', '-i', id, 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1',
    '-U', user, '-d', 'beerpassport', ...variables], { input });
}
function owned(kind, id) {
  const field = kind === 'network' ? '.Labels' : '.Config.Labels';
  return docker([kind, 'inspect', '--format', `{{ index ${field} "${label}" }}`, id]) === tag;
}
function cleanup() {
  let failed = false;
  function remove(kind, id, args) {
    try {
      const format = kind === 'network' ? '{{ index .Labels "' + label + '" }}' :
        '{{ index .Config.Labels "' + label + '" }}';
      if (docker([kind, 'inspect', '--format', format, id]) !== tag) throw new Error('ownership mismatch');
      docker(args); console.log(`Cleaned ${kind} ${id}`);
    } catch (error) { failed = true; console.error(`Preserved ${kind} ${id}: ${error.message}`); }
  }
  for (const id of containers.reverse()) remove('container', id, ['rm', '-f', id]);
  if (network) remove('network', network, ['network', 'rm', network]);
  for (const image of images.reverse()) remove('image', image, ['image', 'rm', image]);
  if (temp) fs.rmSync(temp, { recursive: true, force: true });
  if (failed) process.exitCode = 1;
}
function digest(file) { return createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function ledger(id) {
  return sql(id, `SELECT count(*) || ':' || md5(string_agg(migration_name || ':' || checksum, ',' ORDER BY migration_name))
    FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;`);
}
function verifyLedger(id, source = server) {
  const dir = path.join(source, 'prisma/migrations');
  const expected = fs.readdirSync(dir, { withFileTypes: true }).filter(x => x.isDirectory())
    .map(x => `${x.name}:${digest(path.join(dir, x.name, 'migration.sql'))}`).sort();
  const actual = sql(id, `SELECT migration_name || ':' || checksum FROM _prisma_migrations
    WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name;`).split('\n');
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('Migration ledger differs from source');
}
function migrationNames(root) {
  return fs.readdirSync(path.join(root, 'prisma/migrations'), { withFileTypes: true })
    .filter(x => x.isDirectory()).map(x => x.name).sort();
}
function verifyUpgradeSources(oldServer) {
  const before = migrationNames(oldServer), after = migrationNames(server);
  if (JSON.stringify(after.slice(0, before.length)) !== JSON.stringify(before)) {
    throw new Error('Previous migrations are not a prefix of the current chain');
  }
  for (const name of before) {
    const file = `prisma/migrations/${name}/migration.sql`;
    if (!after.includes(name) || digest(path.join(oldServer, file)) !== digest(path.join(server, file))) {
      throw new Error(`Applied migration changed: ${name}`);
    }
  }
  const pending = after.filter(name => !before.includes(name));

  console.log(`Upgrade from ${before.length} migrations; pending ${pending.join(', ')}`);
  return { before, pending };
}
function migrate(image) {
  return docker(['run', '--rm', '--network', network, '-e',
    'DATABASE_URL=postgresql://postgres:disposable@db:5432/beerpassport?schema=public', image]);
}
function waitForDb(id) {
  for (let i = 0; i < 60; i++) {
    const r = spawnSync('docker', ['exec', id, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'beerpassport']);
    if (r.status === 0) return;
    if (docker(['container', 'inspect', '--format', '{{.State.Running}}', id]) !== 'true') {
      throw new Error(`PostgreSQL exited during startup: ${docker(['logs', '--tail', '30', id])}`);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
  throw new Error('PostgreSQL did not become ready');
}
function provision(id) {
  const serverSql = name => fs.readFileSync(path.join(server, 'server/db', name), 'utf8');
  const adminSql = name => fs.readFileSync(path.join(admin, 'server/db', name), 'utf8');
  sql(id, serverSql('server-runtime-role-bootstrap.sql'));
  sql(id, serverSql('server-runtime-role.sql'));
  sql(id, "ALTER ROLE beerpassport_server_runtime PASSWORD 'disposable';");
  sql(id, adminSql('readonly-role.sql'), 'postgres', ['-v', 'viewer_password=disposable']);
  sql(id, adminSql('approval-role.sql'), 'postgres', ['-v', 'approver_password=disposable']);
  sql(id, adminSql('discovery-reviewer-role.sql'), 'postgres', ['-v', 'reviewer_password=disposable']);
  for (const file of ['catalog-writer-role.sql', 'collection-admin-writer-role.sql', 'admin-access-role.sql']) sql(id, adminSql(file));
  sql(id, serverSql('artwork-admin-role-bootstrap.sql'));
  sql(id, serverSql('artwork-admin-role.sql'));
  sql(id, serverSql('verify-server-runtime-role.sql'), 'beerpassport_server_runtime');
  sql(id, `DO $$ BEGIN
    IF has_table_privilege('beerpassport_admin_viewer', 'users', 'INSERT,UPDATE,DELETE') OR
       has_table_privilege('beerpassport_admin_approver', 'users', 'INSERT,UPDATE,DELETE') OR
       has_table_privilege('beerpassport_server_runtime', 'admin_access_grants', 'INSERT,UPDATE,DELETE')
    THEN RAISE EXCEPTION 'Unexpected write privilege'; END IF;
  END $$;`);
  for (const [role, statement] of [
    ['beerpassport_admin_viewer', 'UPDATE users SET private = false WHERE false'],
    ['beerpassport_admin_viewer', 'SELECT notification_token FROM users'],
    ['beerpassport_admin_approver', 'UPDATE users SET private = false WHERE false'],
    ['beerpassport_server_runtime', 'DELETE FROM admin_access_grants WHERE false'],
  ]) {
    sql(id, `DO $$ BEGIN
      BEGIN
        EXECUTE '${statement}';
      EXCEPTION WHEN insufficient_privilege THEN RETURN;
      END;
      RAISE EXCEPTION 'Expected permission denial';
    END $$;`, role);
  }
  console.log('Role privilege verification and denied operations passed');
}
function exerciseWriters(id) {
  const operations = [
    ['beerpassport_catalog_writer', `UPDATE beers SET name = 'Synthetic catalog edit' WHERE id = 9201`],
    ['beerpassport_collection_admin_writer', `UPDATE collections SET description = 'Synthetic edit' WHERE id = 9101`],
    ['beerpassport_admin_access_writer', `INSERT INTO admin_access_grants (uid, granted_by_uid) VALUES ('rehearsal-stranger', 'rehearsal-owner')`],
    ['beerpassport_artwork_admin', `INSERT INTO artwork_assets (role, title) VALUES ('scene', 'Synthetic draft')`],
  ];
  for (const [role, statement] of operations) {
    sql(id, `BEGIN; DO $$ DECLARE n integer; BEGIN
      ${statement}; GET DIAGNOSTICS n = ROW_COUNT;
      IF n <> 1 THEN RAISE EXCEPTION 'Expected one written row'; END IF;
    END $$; ROLLBACK;`, role);
    sql(id, `DO $$ BEGIN BEGIN
      EXECUTE 'DELETE FROM users WHERE false';
      EXCEPTION WHEN insufficient_privilege THEN RETURN; END;
      RAISE EXCEPTION 'Expected denied user deletion'; END $$;`, role);
    console.log(`${role}: scoped write succeeded, user deletion denied`);
  }
}
function startServer(image) {
  return start('api', image, ['-e', 'PORT=3000', '-e', 'FIREBASE_PROJECT_ID=ci-rehearsal',
    '-e',
    'DATABASE_URL=postgresql://beerpassport_server_runtime:disposable@db:5432/beerpassport',
    '-v', `${probes}:/probe:ro`, '--entrypoint', 'node'], ['--require', '/probe/server-auth.cjs',
    '/beer-passport-server/dist/src/index.js']);
}
function startAdmin(image) {
  return start('admin', image, ['-e', 'ADMIN_OWNER_UID=rehearsal-owner', '-e',
    'DATABASE_URL=postgresql://beerpassport_admin_viewer:disposable@db:5432/beerpassport', '-e',
    'DATABASE_URL_WRITE=postgresql://beerpassport_admin_approver:disposable@db:5432/beerpassport',
    '-v', `${probes}:/probe:ro`, '--entrypoint', 'node'], ['/probe/admin-start.cjs']);
}
function probe(image, serverVersion, adminVersion, imageId) {
  // Wait for both HTTP listeners; the assertions below are never retried.
  const wait = `for (let i=0;i<60;i++){try{const r=await Promise.all([fetch('http://api:3000/health'),fetch('http://admin:4100/admin-api/v1/health')]);if(r.every(x=>x.ok))process.exit(0)}catch{}await new Promise(r=>setTimeout(r,1000))}process.exit(1)`;
  try {
    docker(['run', '--rm', '--network', network, '--entrypoint', 'node', image, '--input-type=module', '-e', wait]);
    const output = docker(['run', '--rm', '--network', network, '-v', `${probes}:/probe:ro`, '--entrypoint', 'node',
      image, '/probe/probe.cjs', 'http://api:3000', 'http://admin:4100', serverVersion, adminVersion, String(imageId)]);
    if (output) console.log(output);
  } catch (error) {
    for (const id of containers.slice(-2)) {
      if (!owned('container', id)) continue;
      const logs = spawnSync('docker', ['logs', '--tail', '30', id], { encoding: 'utf8' });
      console.error(`Disposable API ${id}: ${logs.stdout}\n${logs.stderr}`);
    }
    throw error;
  }
}
try {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), tag + '-'));
  const oldServer = archive(server, previous.server, 'server-previous');
  const oldAdmin = archive(admin, previous.admin, 'admin-previous');
  // The historical dependency tree uses SlowBuffer, removed in Node 26.
  // Build its unchanged source with a compatible runtime in this disposable copy.
  const historicalDockerfile = path.join(oldServer, 'Dockerfile');
  const historicalBuild = fs.readFileSync(historicalDockerfile, 'utf8');
  if (previous.server === 'c61f57070f7196aeb38fb55bcfea4678b7fef6e1') {
    if (!historicalBuild.includes('FROM node:lts-alpine')) throw new Error('Historical base image changed');
    fs.writeFileSync(historicalDockerfile, historicalBuild.replace('FROM node:lts-alpine',
      'FROM node:20-alpine3.19@sha256:1cc9088b0fbcb2009a8fc2cb57916cd129cd5e32b3c75fb12bb24bac76917a96'));
  }
  const upgrade = verifyUpgradeSources(oldServer);
  const currentServer = git(server, ['rev-parse', 'HEAD']);
  const currentAdmin = git(admin, ['rev-parse', 'HEAD']);
  console.log(`Server schema SHA256 ${digest(path.join(server, 'prisma/schema.prisma'))}`);
  console.log(`Admin schema SHA256 ${digest(path.join(admin, 'server/prisma/schema.prisma'))}`);
  console.log(`Migration manifest SHA256 ${digest(path.join(server, 'prisma/migration-checksums.sha256'))}`);
  const migrations = build('migrations', server, path.join(server, 'Dockerfile.migrations'), currentServer);
  const priorMigrations = build('prior-migrations', oldServer, path.join(oldServer, 'Dockerfile.migrations'), previous.server);
  const servers = [build('server-current', server, path.join(server, 'Dockerfile'), currentServer),
    build('server-prior', oldServer, path.join(oldServer, 'Dockerfile'), previous.server)];
  const admins = [build('admin-current', path.join(admin, 'server'), path.join(admin, 'server/Dockerfile'), currentAdmin),
    build('admin-prior', path.join(oldAdmin, 'server'), path.join(oldAdmin, 'server/Dockerfile'), previous.admin)];
  network = docker(['network', 'create', '--label', `${label}=${tag}`, tag]);
  for (const scenario of ['empty', 'previous']) {
    const db = start('db', 'postgres:16-alpine', ['--tmpfs', '/var/lib/postgresql/data',
      '-e', 'POSTGRES_PASSWORD=disposable', '-e', 'POSTGRES_DB=beerpassport']);
    waitForDb(db);
    if (scenario === 'previous') {
      migrate(priorMigrations);
      verifyLedger(db, oldServer);
      sql(db, fs.readFileSync(path.join(probes, 'fixture.sql'), 'utf8'));
      console.log(`Previous ledger ${ledger(db)}`);
      if (!ledger(db).startsWith(`${upgrade.before.length}:`)) throw new Error('Unexpected previous ledger');
    }
    const applied = migrate(migrations);
    if (scenario === 'previous') {
      for (const name of upgrade.pending) {
        if (!applied.includes(name)) throw new Error(`Pending migration did not run: ${name}`);
      }
      console.log(`Upgrade applied ${upgrade.pending.length} migrations`);
    }
    verifyLedger(db);
    const first = ledger(db);
    const reapplied = migrate(migrations);
    if (!reapplied.includes('No pending migrations to apply') || ledger(db) !== first) {
      throw new Error('Migration reapply changed the ledger or did not skip');
    }
    console.log(`${scenario} migrated ledger ${first}; reapply skipped`);
    sql(db, fs.readFileSync(path.join(server, 'server/db/verify-sql-only-contracts.sql'), 'utf8'));
    if (scenario === 'empty') sql(db, fs.readFileSync(path.join(probes, 'fixture.sql'), 'utf8'));
    sql(db, fs.readFileSync(path.join(probes, 'current-fixture.sql'), 'utf8'));
    sql(db, `DO $$ BEGIN IF NOT EXISTS (SELECT FROM user_badges WHERE id = 9101 AND earned
      AND earned_at = TIMESTAMP '2025-01-01 00:00:00') OR NOT EXISTS
      (SELECT FROM notifications WHERE user_id = 9101 AND type::text = 'FOLLOW_REQUEST') OR NOT EXISTS
      (SELECT FROM follow_requests WHERE requester_id = 9103 AND target_id = 9101)
      THEN RAISE EXCEPTION 'Synthetic history was not preserved'; END IF; END $$;`);
    provision(db);
    exerciseWriters(db);
    docker(['run', '--rm', '--network', network, '-e',
      'DATABASE_URL=postgresql://beerpassport_server_runtime:disposable@db:5432/beerpassport',
      '-v', `${probes}:/probe:ro`, '--entrypoint', 'node', servers[0], '/probe/artwork-probe.cjs']);
    console.log('Artwork inheritance, theme fallback and bundled fallback passed');
    let combination = 0;
    for (const si of [0, 1]) for (const ai of [0, 1]) {
      const s = startServer(servers[si]), a = startAdmin(admins[ai]);
      probe(servers[si], si ? 'prior' : 'current', ai && !safeBaseline ? 'prior' : 'current', 9201 + combination++);
      console.log(`${scenario}: ${si ? 'prior' : 'current'} Server / ${ai ? 'prior' : 'current'} Admin probes passed`);
      for (const id of [a, s]) {
        if (!owned('container', id)) throw new Error('Container ownership changed');
        docker(['rm', '-f', id]); containers.splice(containers.indexOf(id), 1);
      }
    }
    if (sql(db, `SELECT count(*) FROM image_review_events WHERE beverage_id = 9201 AND action = 'reject';`) !== '4') {
      throw new Error('Scoped decisions did not produce four audit events');
    }
    // A deliberately incompatible schema must be detected by Prisma diff.
    sql(db, 'ALTER TABLE user_badges RENAME COLUMN earned_at TO incompatible_earned_at;');
    const r = spawnSync('docker', ['run', '--rm', '--network', network, '-e',
      'DATABASE_URL=postgresql://postgres:disposable@db:5432/beerpassport?schema=public', migrations,
      'migrate', 'diff', '--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--script', '--exit-code'],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (r.status !== 2 || !r.stdout.includes('earned_at')) throw new Error('Incompatible drift was not detected');
    console.log(`${scenario}: incompatible drift detected`);
    if (!owned('container', db)) throw new Error('Database ownership changed');
    docker(['rm', '-f', db]); containers.splice(containers.indexOf(db), 1);
  }
} catch (error) {
  console.error(error.message); process.exitCode = 1;
} finally { cleanup(); }
