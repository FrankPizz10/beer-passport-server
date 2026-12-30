import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { resolveArtworkBatch } from '../../src/Artwork/resolver';
import { artworkDerivativeKey } from '../../src/Artwork/storage';
import { publishAssignment, retireAssignment, retireVersion } from '../../src/Artwork/assignments';
import { artworkTarget } from '../../src/Artwork/catalog';

const live = process.env.ARTWORK_INGEST_LIVE === '1' ? describe : describe.skip;

live('canonical resolution against isolated PostgreSQL', () => {
  let db: PrismaClient;
  const hash = 'b'.repeat(64);
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL || 'invalid:');
    const tag = process.env.ARTWORK_INGEST_RUN || '';
    if (
      !/^[a-f0-9]{16}$/.test(tag) ||
      url.protocol !== 'postgresql:' ||
      url.hostname !== '127.0.0.1' ||
      !url.port ||
      ['54329', '5432', '54339'].includes(url.port) ||
      url.pathname !== '/artwork_ingest_' + tag ||
      url.username !== 'artwork_test' ||
      url.search ||
      url.hash
    )
      throw new Error('Isolated database required');
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString() }) });
  });
  afterAll(async () => {
    if (db) await db.$disconnect();
  });

  async function pin(role: string, target: Record<string, number | string>, variant = 'day') {
    const asset = await db.artwork_assets.create({
      data: { role, title: 'Synthetic resolver ' + role, status: 'approved' },
    });
    const version = await db.artwork_versions.create({
      data: {
        asset_id: asset.id,
        version_number: 1,
        status: 'draft',
        master_sha256: hash,
        width: 100,
        height: 100,
      },
    });
    const v = await db.artwork_variants.create({
      data: {
        version_id: version.id,
        variant,
        master_sha256: hash,
        width: 100,
        height: 100,
      },
    });
    await db.artwork_derivatives.create({
      data: {
        variant_id: v.id,
        slot_class: 'beer_row',
        width: 100,
        height: 100,
        format: 'png',
        byte_size: 10,
        sha256: hash,
        storage_ref: artworkDerivativeKey(asset.id, version.id, variant, 'beer_row', 100, hash),
      },
    });
    await db.artwork_versions.update({ where: { id: version.id }, data: { status: 'approved' } });
    const assignment = await db.artwork_assignments.create({
      data: {
        role,
        ...target,
        asset_id: asset.id,
        version_id: version.id,
      },
    });
    await publishAssignment(db, assignment.id, 'resolver-test');
    return { asset, version, assignment };
  }

  test('published pins survive retirement, withdrawal falls through, and badge and avatar state remain unchanged', async () => {
    const category = await db.categories.create({ data: { cat_name: 'Resolver category' } });
    const style = await db.styles.create({
      data: { style_name: 'Resolver style', cat_id: category.id },
    });
    const beer = await db.beers.create({
      data: { name: 'Resolver beer', style_id: style.id, cat_id: category.id },
    });
    const collection = await db.collections.create({
      data: { name: 'Resolver collection', difficulty: 1, description: 'Synthetic' },
    });
    const user = await db.users.create({
      data: {
        uid: 'resolver-user',
        email: 'resolver@example.invalid',
        user_name: 'resolver-user',
        age: 25,
      },
    });
    const badge = await db.user_badges.create({
      data: {
        user_id: user.id,
        collection_id: collection.id,
        earned: true,
        progress: 0.75,
        earned_at: new Date('2026-01-01T00:00:00Z'),
      },
    });
    const scene = await pin('scene', { category_id: category.id });
    const glass = await pin('glassware', { style_id: style.id }, 'transparent');
    const stamp = await pin('collection_stamp', { collection_id: collection.id });
    const avatar = await pin('avatar', { avatar_id: 'AV-01' });
    await db.users.update({ where: { id: user.id }, data: { avatar_id: 'AV-01' } });
    const target = await artworkTarget(db, 'beer', String(beer.id));
    if (!target) throw new Error('Missing beer');
    const sign = async () => 'https://example.invalid/derivative';
    await retireVersion(db, scene.version.id);
    const [resolved, collectionArt, avatarArt] = await resolveArtworkBatch(
      db,
      [target, { type: 'collection', id: collection.id }, { type: 'avatar', id: 'AV-01' }],
      'night',
      sign,
    );
    expect(resolved).toMatchObject({
      scene: {
        asset_id: scene.asset.id,
        variant_fallback: 'day_for_night',
        source: 'category_default',
      },
      foreground: { asset_id: glass.asset.id, variant: 'transparent' },
    });
    expect(collectionArt).toMatchObject({
      stamp: { asset_id: stamp.asset.id, is_designated: true },
    });
    expect(avatarArt).toMatchObject({ avatar: { asset_id: avatar.asset.id } });
    await retireAssignment(db, avatar.assignment.id, 'resolver-test');
    await retireAssignment(db, stamp.assignment.id, 'resolver-test');
    const [withdrawn, generic] = await resolveArtworkBatch(
      db,
      [
        { type: 'avatar', id: 'AV-01' },
        { type: 'collection', id: collection.id },
      ],
      'day',
      sign,
    );
    expect(withdrawn).toMatchObject({ avatar: { source: 'bundled_fallback' } });
    expect(generic).toMatchObject({
      stamp: { stamp_source: 'generic_fallback', is_designated: false },
    });
    expect(await db.user_badges.findUnique({ where: { id: badge.id } })).toEqual(badge);
    expect((await db.users.findUnique({ where: { id: user.id } }))?.avatar_id).toBe('AV-01');
  });
});
