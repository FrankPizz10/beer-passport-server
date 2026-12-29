// Child process used only by the isolated live test. Exit after the last upload
// and before finalization to exercise recovery from process termination.
const fs = require('node:fs');
const ts = require('typescript');
const url = new URL(process.env.DATABASE_URL || 'invalid:');
const tag = process.env.ARTWORK_INGEST_RUN || '';
if (
  process.env.ARTWORK_INGEST_LIVE !== '1' ||
  !/^[a-f0-9]{16}$/.test(tag) ||
  url.protocol !== 'postgresql:' ||
  url.hostname !== '127.0.0.1' ||
  !url.port ||
  ['54329', '5432', '54339'].includes(url.port) ||
  url.username !== 'artwork_test' ||
  url.pathname !== `/artwork_ingest_${tag}` ||
  url.search ||
  url.hash ||
  process.env.ARTWORK_STORAGE_MODE !== 'local' ||
  process.env.ARTWORK_STORAGE_BUCKET !== 'beerpassport-artwork-local-test' ||
  !/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.ARTWORK_STORAGE_ENDPOINT || '')
) {
  throw new Error('Isolated ingestion harness required');
}
// Load the same TypeScript sources and synthetic fixture as the live suite.
require.extensions['.ts'] = (module, filename) => {
  const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  module._compile(source, filename);
};
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { ArtworkIngestion } = require('../src/Artwork/ingestion.ts');
const { ArtworkStorage, artworkStorageConfig } = require('../src/Artwork/storage.ts');
const { fixture } = require('../test/Artwork/ingestionFixtures.ts');

async function main() {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString() }) });
  const store = new ArtworkStorage(artworkStorageConfig(process.env));
  const f = await fixture('live-process-interrupt');
  let writes = 0;
  const interrupted = {
    put: async (key, bytes, type, signal) => {
      await store.put(key, bytes, type, signal);
      if (++writes === 4) {
        fs.writeSync(1, key + '\n');
        process.kill(process.pid, 'SIGKILL');
      }
    },
    head: (key, signal) => store.head(key, signal),
    get: (key, signal) => store.get(key, signal),
  };
  try {
    await new ArtworkIngestion(db, interrupted, f.policy).ingest(
      f.identity,
      f.submissions,
      'tester',
    );
  } finally {
    await db.$disconnect();
  }
  throw new Error('Expected interruption did not occur');
}
main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
