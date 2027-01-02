const assert = require('node:assert/strict');
const { PrismaClient } = require('/beer-passport-server/node_modules/@prisma/client');
const { PrismaPg } = require('/beer-passport-server/node_modules/@prisma/adapter-pg');
const { resolveArtworkBatch } = require('/beer-passport-server/dist/src/Artwork/resolver.js');

async function main() {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
  try {
    const signed = [];
    const [inherited, missing] = await resolveArtworkBatch(db, [
      { type: 'beer', id: 9201, styleId: 9201, categoryId: 9201 },
      { type: 'beer', id: 9202 },
    ], 'night', async key => { signed.push(key); return 'https://example.invalid/' + key; });
    assert.equal(inherited.scene.source, 'style_default');
    assert.equal(inherited.scene.asset_id, 9301);
    assert.equal(inherited.scene.variant_fallback, 'day_for_night');
    assert.equal(inherited.scene.derivatives.length, 1);
    assert.equal(signed.length, 1);
    assert.equal(missing.scene.source, 'bundled_fallback');
    assert.equal(inherited.foreground.source, 'bundled_fallback');
  } finally { await db.$disconnect(); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
