// Read-only local build evidence. Keep the input list aligned with Dockerfile COPY.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

function provenance(root) {
  const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
  const sha = git('rev-parse', 'HEAD');
  const dirty = Boolean(git('status', '--porcelain', '--untracked-files=normal'));
  const hash = crypto.createHash('sha256');
  const files = ['Dockerfile', '.dockerignore', 'tsconfig.json', 'context.ts',
    'prisma.config.ts', '.babelrc', 'src', 'prisma', 'data', 'scripts',
    ...fs.readdirSync(root).filter(n => /^package.*\.json$/.test(n))];
  function visit(relative) {
    const full = path.join(root, relative);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) throw new Error('Symlink in build inputs');
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(full).sort()) {
        if (name === 'node_modules' || name === '.git' || (name === '.env' || name.startsWith('.env.')) ||
            name.endsWith('.md')) continue;
        visit(path.join(relative, name));
      }
    } else if (stat.isFile()) {
      const content = fs.readFileSync(full);
      hash.update(JSON.stringify([relative.split(path.sep).join('/'), stat.mode & 0o111, content.length]));
      hash.update(content);
    } else throw new Error('Unsupported build input');
  }
  for (const entry of files.sort()) visit(entry);
  return { sha, dirty, fingerprint: hash.digest('hex') };
}

if (require.main === module) {
  try { process.stdout.write(JSON.stringify(provenance(process.cwd())) + '\n'); }
  catch { process.stderr.write('Local build provenance could not be established.\n'); process.exitCode = 1; }
}
module.exports = { provenance };
