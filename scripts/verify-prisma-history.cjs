// Verify the checked-in PostgreSQL migration history without a database.
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const manifestPath = 'prisma/migration-checksums.sha256';
const migrationPattern = /^\d{14}_[a-z0-9_]+$/;

function migrationFiles(directory) {
  const base = path.join(directory, 'prisma/migrations');
  const files = ['prisma/migrations/migration_lock.toml'];
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (!migrationPattern.test(entry.name)) throw new Error(`Invalid migration name: ${entry.name}`);
    files.push(`prisma/migrations/${entry.name}/migration.sql`);
  }
  if (files.length < 2) throw new Error('No PostgreSQL migrations found');
  return files.sort();
}

function checksums(directory) {
  return migrationFiles(directory).map(file => {
    const digest = createHash('sha256').update(fs.readFileSync(path.join(directory, file))).digest('hex');
    return `${digest}  ${file}\n`;
  }).join('');
}

function verifyChecksums(directory) {
  const expected = fs.readFileSync(path.join(directory, manifestPath), 'utf8');
  if (checksums(directory) !== expected) throw new Error('Migration checksum manifest differs from the checked-in history');
}

function git(directory, args) {
  return execFileSync('git', args, { cwd: directory, encoding: 'utf8' });
}

// A manifest update cannot authorize edits to migrations already in the base.
function verifyHistory(directory, base, head) {
  if (![base, head].every(ref => /^[0-9a-f]{40}$/.test(ref))) throw new Error('Full Git SHAs required');
  const previous = git(directory, ['ls-tree', '-r', '--name-only', base, '--', 'prisma/migrations'])
    .split('\n').filter(file => /^prisma\/migrations\/\d{14}_[a-z0-9_]+\/migration\.sql$/.test(file));
  const last = previous.map(file => file.split('/')[2]).sort().at(-1);
  const changes = git(directory, ['diff', '--name-status', '--no-renames', base, head, '--', 'prisma/migrations']);
  for (const line of changes.trim().split('\n').filter(Boolean)) {
    const [status, file] = line.split('\t');
    if (file === 'prisma/migrations/README.md' && status === 'M') continue;
    const match = /^prisma\/migrations\/(\d{14}_[a-z0-9_]+)\/migration\.sql$/.exec(file);
    if (status !== 'A' || !match || (last && match[1].slice(0, 14) <= last.slice(0, 14))) {
      throw new Error(`Existing migration history is immutable: ${line}`);
    }
  }
}

if (require.main === module) {
  try {
    if (process.argv[2] === '--print') process.stdout.write(checksums(root));
    else {
      verifyChecksums(root);
      if (process.argv.length > 2) {
        if (process.argv[2] !== '--base' || process.argv.length !== 5) throw new Error('Usage: --base <sha> <sha>');
        verifyHistory(root, process.argv[3], process.argv[4]);
      }
      console.log('PostgreSQL migration checksums and history verified');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { checksums, verifyChecksums, verifyHistory };
