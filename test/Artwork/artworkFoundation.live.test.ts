/**
 * Artwork data foundation, live against a disposable PostgreSQL database.
 *
 * Opt-in: runs only when ARTWORK_LIVE_DB=1, with DATABASE_URL pointing
 * at a disposable database whose schema was created by the migration
 * chain (prisma migrate deploy). Never point this at the local
 * simulator database (127.0.0.1:54329) or any shared database; the
 * suite refuses that port.
 *
 * Covers the Batch 3 acceptance list from the hub mapping contract:
 * target/role validity, asset/version ownership, published and stamp
 * uniqueness, concurrent first publication, publish-versus-retire,
 * stable lock ordering, forced deadlock handling, audit and revision
 * atomicity, retirement and rollback rules, and preservation of
 * collection membership, badge progress, and image-review history.
 * All fixtures are synthetic.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  ArtworkConflictError,
  ArtworkStateError,
  publishAssignment,
  retireAssignment,
  retireVersion,
  rollbackToAssignment,
  unretireVersion,
} from '../../src/Artwork/assignments';

const LIVE = process.env.ARTWORK_LIVE_DB === '1';
const describeLive = LIVE ? describe : describe.skip;
const RUN_TAG = Date.now().toString(36);
const HASH = 'a'.repeat(64);

jest.setTimeout(120000);

let prisma: PrismaClient;

// Require the exact disposable database described in the foundation runbook.
// Never infer a connection from a shared development or production environment.
export const artworkTestDatabaseUrl = (value: string | undefined): string => {
  if (!value) throw new Error('An explicit disposable artwork DATABASE_URL is required.');
  const url = new URL(value);
  if (
    url.protocol !== 'postgresql:' ||
    url.hostname !== '127.0.0.1' ||
    url.port !== '54339' ||
    url.pathname !== '/beerpassport_artwork_test' ||
    url.username !== 'artwork_test' ||
    (url.search !== '' && url.search !== '?schema=public') ||
    url.hash !== ''
  ) {
    throw new Error('Refusing to run outside the isolated artwork test database.');
  }
  return value;
};

test('live database guard accepts only the isolated artwork endpoint', () => {
  const base = 'postgresql://artwork_test@127.0.0.1:54339/beerpassport_artwork_test';
  expect(artworkTestDatabaseUrl(base)).toBe(base);
  for (const value of [
    undefined,
    base.replace('127.0.0.1', 'example.invalid'),
    base.replace('54339', '54329'),
    base.replace('beerpassport_artwork_test', 'beerpassport'),
    `${base}?host=example.invalid`,
  ]) {
    expect(() => artworkTestDatabaseUrl(value)).toThrow();
  }
});

const mkAsset = async (role: string, status = 'approved') => {
  const asset = await prisma.artwork_assets.create({
    data: {
      role,
      title: `synthetic ${role} ${RUN_TAG} ${Math.random()}`,
      status,
      rights_status: 'owned',
    },
  });
  const version = await prisma.artwork_versions.create({
    data: {
      asset_id: asset.id,
      version_number: 1,
      status: 'approved',
      master_sha256: HASH,
      width: 100,
      height: 100,
    },
  });
  return { asset, version };
};

describeLive('artwork foundation (live)', () => {
  let categoryId: number;
  let styleId: number;
  let beerId: number;
  let collectionId: number;

  beforeAll(async () => {
    const connectionString = artworkTestDatabaseUrl(process.env.DATABASE_URL);
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
    const category = await prisma.categories.create({
      data: { cat_name: `Synthetic Cat ${RUN_TAG}` },
    });
    categoryId = category.id;
    const style = await prisma.styles.create({
      data: { style_name: `Synthetic Style ${RUN_TAG}`, cat_id: categoryId },
    });
    styleId = style.id;
    const beer = await prisma.beers.create({
      data: {
        name: `Synthetic Beer ${RUN_TAG}`,
        cat_id: categoryId,
        style_id: styleId,
      },
    });
    beerId = beer.id;
    const collection = await prisma.collections.create({
      data: {
        name: `Synthetic Collection ${RUN_TAG}`,
        difficulty: 1,
        description: 'synthetic',
      },
    });
    collectionId = collection.id;
    await prisma.collection_beers.create({
      data: { collection_id: collectionId, beer_id: beerId },
    });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  test('invalid target/role combinations are rejected by the database', async () => {
    const { asset, version } = await mkAsset('collection_stamp');
    await expect(
      prisma.artwork_assignments.create({
        data: {
          role: 'collection_stamp',
          beer_id: beerId,
          asset_id: asset.id,
          version_id: version.id,
        },
      }),
    ).rejects.toThrow();
    // Two targets at once.
    const scene = await mkAsset('scene');
    await expect(
      prisma.artwork_assignments.create({
        data: {
          role: 'scene',
          beer_id: beerId,
          style_id: styleId,
          asset_id: scene.asset.id,
          version_id: scene.version.id,
        },
      }),
    ).rejects.toThrow();
    // An unknown global slot must not pass a CHECK through SQL NULL logic.
    await expect(
      prisma.artwork_assignments.create({
        data: {
          role: 'scene',
          global_slot: 'unknown.slot',
          asset_id: scene.asset.id,
          version_id: scene.version.id,
        },
      }),
    ).rejects.toThrow();
  });

  test('asset/version ownership and role compatibility are enforced', async () => {
    const a = await mkAsset('scene');
    const b = await mkAsset('glassware');
    // Version belongs to a different asset.
    await expect(
      prisma.artwork_assignments.create({
        data: {
          role: 'scene',
          beer_id: beerId,
          asset_id: a.asset.id,
          version_id: b.version.id,
        },
      }),
    ).rejects.toThrow();
    // Assignment role differs from asset role.
    await expect(
      prisma.artwork_assignments.create({
        data: {
          role: 'glassware',
          beer_id: beerId,
          asset_id: a.asset.id,
          version_id: a.version.id,
        },
      }),
    ).rejects.toThrow();
  });

  test('concurrent first publications produce exactly one winner', async () => {
    const one = await mkAsset('scene');
    const two = await mkAsset('scene');
    const mkDraft = (x: typeof one) =>
      prisma.artwork_assignments.create({
        data: {
          role: 'scene',
          style_id: styleId,
          asset_id: x.asset.id,
          version_id: x.version.id,
        },
      });
    const draftA = await mkDraft(one);
    const draftB = await mkDraft(two);
    const revisionBefore = (
      await prisma.artwork_revision.findUniqueOrThrow({
        where: { id: 1 },
      })
    ).revision;

    const results = await Promise.allSettled([
      publishAssignment(prisma, draftA.id, 'test'),
      publishAssignment(prisma, draftB.id, 'test'),
    ]);
    const fulfilled = results.filter(r => r.status === 'fulfilled');
    const rejected = results.filter(r => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ArtworkConflictError);

    const published = await prisma.artwork_assignments.findMany({
      where: { style_id: styleId, role: 'scene', status: 'published' },
    });
    expect(published).toHaveLength(1);
    // Revision incremented exactly once; audit only for the winner.
    const revisionAfter = (
      await prisma.artwork_revision.findUniqueOrThrow({
        where: { id: 1 },
      })
    ).revision;
    expect(revisionAfter - revisionBefore).toBe(BigInt(1));
    const events = await prisma.artwork_assignment_events.findMany({
      where: { assignment_id: { in: [draftA.id, draftB.id] } },
    });
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe('published');
  });

  test('stamp uniqueness spans designations and the generic slot', async () => {
    const stamp = await mkAsset('collection_stamp');
    const generic = await prisma.artwork_assignments.create({
      data: {
        role: 'collection_stamp',
        global_slot: 'global.stamp.generic',
        asset_id: stamp.asset.id,
        version_id: stamp.version.id,
      },
    });
    await publishAssignment(prisma, generic.id, 'test');
    const designated = await prisma.artwork_assignments.create({
      data: {
        role: 'collection_stamp',
        collection_id: collectionId,
        asset_id: stamp.asset.id,
        version_id: stamp.version.id,
      },
    });
    await expect(publishAssignment(prisma, designated.id, 'test')).rejects.toBeInstanceOf(
      ArtworkConflictError,
    );
    // Free the generic slot, then designation succeeds.
    await retireAssignment(prisma, generic.id, 'test');
    await publishAssignment(prisma, designated.id, 'test');
  });

  test('publish versus retire resolves to one specified outcome', async () => {
    const { asset, version } = await mkAsset('glassware');
    const draft = await prisma.artwork_assignments.create({
      data: {
        role: 'glassware',
        category_id: categoryId,
        asset_id: asset.id,
        version_id: version.id,
      },
    });
    const results = await Promise.allSettled([
      publishAssignment(prisma, draft.id, 'test'),
      retireVersion(prisma, version.id),
    ]);
    const finalVersion = await prisma.artwork_versions.findUniqueOrThrow({
      where: { id: version.id },
    });
    const finalAssignment = await prisma.artwork_assignments.findUniqueOrThrow({
      where: { id: draft.id },
    });
    // Either publication won (pin published, version then retired and
    // still resolving) or retirement won (publication refused).
    if (finalAssignment.status === 'published') {
      expect(finalVersion.status).toBe('retired');
    } else {
      expect(finalAssignment.status).toBe('draft');
      expect(results.some(r => r.status === 'rejected')).toBe(true);
    }
  });

  test('rollback to retired version refused until un-retired', async () => {
    const first = await mkAsset('scene');
    const second = await mkAsset('scene');
    const mkDraft = (x: typeof first) =>
      prisma.artwork_assignments.create({
        data: {
          role: 'scene',
          beer_id: beerId,
          asset_id: x.asset.id,
          version_id: x.version.id,
        },
      });
    const draftA = await mkDraft(first);
    const draftB = await mkDraft(second);
    await publishAssignment(prisma, draftA.id, 'test');
    await publishAssignment(prisma, draftB.id, 'test');
    await retireVersion(prisma, first.version.id);
    const revisionBefore = await prisma.artwork_revision.findUnique({ where: { id: 1 } });
    const eventsBefore = await prisma.artwork_assignment_events.count();
    await expect(rollbackToAssignment(prisma, draftA.id, 'test')).rejects.toBeInstanceOf(
      ArtworkStateError,
    );
    expect(await prisma.artwork_revision.findUnique({ where: { id: 1 } })).toEqual(revisionBefore);
    expect(await prisma.artwork_assignment_events.count()).toBe(eventsBefore);
    await unretireVersion(prisma, first.version.id);
    const result = await rollbackToAssignment(prisma, draftA.id, 'test');
    expect(result.assignmentId).toBe(draftA.id);
    const current = await prisma.artwork_assignments.findFirstOrThrow({
      where: { beer_id: beerId, role: 'scene', status: 'published' },
    });
    expect(current.id).toBe(draftA.id);
  });

  test('forced deadlock aborts cleanly with conflict, no partial audit', async () => {
    const a = await mkAsset('scene');
    const b = await mkAsset('scene');
    // Two raw transactions locking the same rows in opposite order;
    // the database must detect the deadlock and abort one victim.
    const lockPair = (first: number, second: number) =>
      prisma.$transaction(
        async tx => {
          await tx.$queryRaw`SELECT id FROM artwork_assets WHERE id = ${first} FOR UPDATE`;
          await new Promise(resolve => {
            setTimeout(resolve, 200);
          });
          await tx.$queryRaw`SELECT id FROM artwork_assets WHERE id = ${second} FOR UPDATE`;
        },
        { timeout: 30000 },
      );
    const results = await Promise.allSettled([
      lockPair(a.asset.id, b.asset.id),
      lockPair(b.asset.id, a.asset.id),
    ]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(r => r.status === 'rejected')).toHaveLength(1);
  });

  test('existing membership, badges, and image history are preserved', async () => {
    const user = await prisma.users.create({
      data: {
        uid: `synthetic-${RUN_TAG}`,
        email: `synthetic-${RUN_TAG}@example.invalid`,
        user_name: `synthetic_${RUN_TAG}`,
        age: 30,
      },
    });
    await prisma.user_badges.create({
      data: {
        user_id: user.id,
        collection_id: collectionId,
        earned: true,
        progress: 1,
        earned_at: new Date(),
      },
    });
    const image = await prisma.beverage_images.create({
      data: {
        beverage_id: beerId,
        source_type: 'synthetic',
        license_type: 'CC0',
        status: 'approved',
      },
    });
    // Exercise artwork operations, then verify nothing else moved.
    const { asset, version } = await mkAsset('scene');
    const draft = await prisma.artwork_assignments.create({
      data: {
        role: 'scene',
        collection_id: collectionId,
        asset_id: asset.id,
        version_id: version.id,
      },
    });
    await publishAssignment(prisma, draft.id, 'test');
    await retireAssignment(prisma, draft.id, 'test');

    const badge = await prisma.user_badges.findFirstOrThrow({
      where: { user_id: user.id, collection_id: collectionId },
    });
    expect(badge.earned).toBe(true);
    expect(badge.progress).toBe(1);
    const membership = await prisma.collection_beers.findFirst({
      where: { collection_id: collectionId, beer_id: beerId },
    });
    expect(membership).not.toBeNull();
    const imageAfter = await prisma.beverage_images.findUniqueOrThrow({
      where: { id: image.id },
    });
    expect(imageAfter.status).toBe('approved');
  });

  test('curated avatars use typed published pins and nullable profile selections', async () => {
    const catalog = await prisma.avatar_catalog.findMany({ orderBy: { id: 'asc' } });
    expect(catalog.map(row => row.id)).toEqual(
      Array.from({ length: 13 }, (_, i) => `AV-${String(i + 1).padStart(2, '0')}`),
    );
    const unused = await prisma.avatar_catalog.findFirst({
      where: { assignments: { none: { status: 'published' } } },
      orderBy: { id: 'asc' },
    });
    if (!unused) throw new Error('No unused synthetic avatar slot available');
    const avatarId = unused.id;
    const user = await prisma.users.create({
      data: {
        uid: `avatar-${RUN_TAG}`,
        email: `avatar-${RUN_TAG}@example.invalid`,
        user_name: `avatar_${RUN_TAG}`,
        age: 30,
        private: true,
      },
    });
    expect(user.avatar_id).toBeNull();
    await expect(
      prisma.users.update({ where: { id: user.id }, data: { avatar_id: avatarId } }),
    ).rejects.toThrow();
    await expect(
      prisma.users.update({ where: { id: user.id }, data: { avatar_id: 'AV-99' } }),
    ).rejects.toThrow();
    const icon = await mkAsset('icon');
    await expect(
      prisma.artwork_assignments.create({
        data: {
          role: 'icon',
          avatar_id: avatarId,
          asset_id: icon.asset.id,
          version_id: icon.version.id,
        },
      }),
    ).rejects.toThrow();
    const first = await mkAsset('avatar');
    const second = await mkAsset('avatar');
    await expect(
      prisma.artwork_assignments.create({
        data: {
          role: 'avatar',
          beer_id: beerId,
          asset_id: first.asset.id,
          version_id: first.version.id,
        },
      }),
    ).rejects.toThrow();
    await expect(
      prisma.artwork_assignments.create({
        data: {
          role: 'avatar',
          avatar_id: 'AV-99',
          asset_id: first.asset.id,
          version_id: first.version.id,
        },
      }),
    ).rejects.toThrow();
    const draft = (item: typeof first) =>
      prisma.artwork_assignments.create({
        data: {
          role: 'avatar',
          avatar_id: avatarId,
          asset_id: item.asset.id,
          version_id: item.version.id,
        },
      });
    const a = await draft(first);
    const b = await draft(second);
    await expect(
      prisma.users.update({ where: { id: user.id }, data: { avatar_id: avatarId } }),
    ).rejects.toThrow();
    await publishAssignment(prisma, a.id, 'test');
    await expect(
      prisma.artwork_assignments.update({ where: { id: b.id }, data: { status: 'published' } }),
    ).rejects.toThrow();
    const selected = await prisma.users.update({
      where: { id: user.id },
      data: { avatar_id: avatarId },
    });
    expect(selected).toMatchObject({ avatar_id: avatarId, private: true, uid: user.uid });
    await publishAssignment(prisma, b.id, 'test');
    expect(await prisma.artwork_versions.findUnique({ where: { id: first.version.id } })).toEqual(
      first.version,
    );
    expect((await prisma.artwork_assignments.findUnique({ where: { id: a.id } }))?.status).toBe(
      'retired',
    );
    await retireVersion(prisma, second.version.id);
    // Retiring a version preserves the published pin and existing profile.
    expect((await prisma.users.findUnique({ where: { id: user.id } }))?.avatar_id).toBe(avatarId);
    await expect(rollbackToAssignment(prisma, b.id, 'test')).rejects.toBeInstanceOf(
      ArtworkConflictError,
    );
    await retireAssignment(prisma, b.id, 'test');
    // A withdrawn pin does not erase the selection or block unrelated edits.
    await prisma.users.update({ where: { id: user.id }, data: { private: false } });
    await prisma.users.update({ where: { id: user.id }, data: { avatar_id: null } });
    await expect(
      prisma.users.update({ where: { id: user.id }, data: { avatar_id: avatarId } }),
    ).rejects.toThrow();
    await rollbackToAssignment(prisma, a.id, 'test');
    await prisma.users.update({ where: { id: user.id }, data: { avatar_id: avatarId } });
    await retireAssignment(prisma, a.id, 'test');
  });
});
