const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { provenance } = require('./local-build-provenance.cjs');

test('fingerprint detects dirty and untracked build inputs and excludes env files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-provenance-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  try {
    git('init');
    for (const f of ['Dockerfile', '.dockerignore', 'tsconfig.json', 'context.ts',
      'prisma.config.ts', '.babelrc', 'package.json']) fs.writeFileSync(path.join(root, f), 'a');
    for (const d of ['src', 'prisma', 'data', 'scripts']) fs.mkdirSync(path.join(root, d));
    fs.writeFileSync(path.join(root, 'src/app.ts'), 'a');
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
    const clean = provenance(root);
    assert.equal(clean.dirty, false);
    fs.writeFileSync(path.join(root, 'src/app.ts'), 'b');
    const dirty = provenance(root);
    assert.equal(dirty.sha, clean.sha);
    assert.equal(dirty.dirty, true);
    assert.notEqual(dirty.fingerprint, clean.fingerprint);
    fs.writeFileSync(path.join(root, 'src/.env.local'), 'ignored');
    assert.equal(provenance(root).fingerprint, dirty.fingerprint);
    fs.writeFileSync(path.join(root, 'src/new.ts'), 'new');
    assert.notEqual(provenance(root).fingerprint, dirty.fingerprint);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
