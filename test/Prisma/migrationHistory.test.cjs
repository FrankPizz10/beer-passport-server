const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { checksums, verifyChecksums, verifyHistory } = require('../../scripts/verify-prisma-history.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-prisma-history-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, content) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = () => {
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  const manifest = () => write('prisma/migration-checksums.sha256', checksums(root));
  git('init');
  write('prisma/migrations/migration_lock.toml', 'provider = "postgresql"\n');
  write('prisma/migrations/20260101000001_init/migration.sql', 'SELECT 1;\n');
  manifest();
  const base = commit();
  return { root, write, git, commit, manifest, base };
}

test('detects changed SQL even if the manifest is regenerated', t => {
  const f = fixture(t);
  f.write('prisma/migrations/20260101000001_init/migration.sql', 'SELECT 2;\n');
  assert.throws(() => verifyChecksums(f.root), /checksum manifest/);
  f.manifest();
  verifyChecksums(f.root);
  assert.throws(() => verifyHistory(f.root, f.base, f.commit()), /immutable/);
});

test('allows only later migrations and rejects removed history', t => {
  const f = fixture(t);
  f.write('prisma/migrations/20260102000001_add/migration.sql', 'SELECT 2;\n');
  f.manifest();
  const later = f.commit();
  verifyHistory(f.root, f.base, later);
  f.write('prisma/migrations/20251231000001_early/migration.sql', 'SELECT 3;\n');
  f.manifest();
  const earlier = f.commit();
  assert.throws(() => verifyHistory(f.root, later, earlier), /immutable/);
  f.git('rm', 'prisma/migrations/20260101000001_init/migration.sql');
  f.manifest();
  assert.throws(() => verifyHistory(f.root, f.base, f.commit()), /immutable/);
});
