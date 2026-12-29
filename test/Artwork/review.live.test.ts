import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtworkStorage, artworkStorageConfig } from '../../src/Artwork/storage';
import {
  approveVersion,
  changeRetirement,
  ingestReviewed,
  publishReviewed,
  registerPolicy,
  restoreAsset,
  assignmentPreview,
} from '../../src/Artwork/review';
import { retireAssignment } from '../../src/Artwork/assignments';
import { digest, fixture } from './ingestionFixtures';

const live = process.env.ARTWORK_INGEST_LIVE === '1' ? describe : describe.skip;
jest.setTimeout(120000);
live('review lifecycle against isolated PostgreSQL and RustFS', () => {
  let db: PrismaClient;
  let store: ArtworkStorage;
  let dir: string;
  const oldFile = process.env.ARTWORK_REVIEWED_POLICIES_FILE;
  const oldHash = process.env.ARTWORK_REVIEWED_POLICIES_SHA256;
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
    const config = artworkStorageConfig(process.env);
    if (
      config.mode !== 'local' ||
      config.bucket !== 'beerpassport-artwork-local-test' ||
      !/^http:\/\/127\.0\.0\.1:\d+$/.test(config.endpoint)
    )
      throw new Error('Isolated storage required');
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString() }) });
    store = new ArtworkStorage(config);
    await store.initializeLocalBucket('http://localhost:3001');
    dir = await mkdtemp(join(tmpdir(), 'artwork-review-'));
  });
  afterAll(async () => {
    if (oldFile === undefined) delete process.env.ARTWORK_REVIEWED_POLICIES_FILE;
    else process.env.ARTWORK_REVIEWED_POLICIES_FILE = oldFile;
    if (oldHash === undefined) delete process.env.ARTWORK_REVIEWED_POLICIES_SHA256;
    else process.env.ARTWORK_REVIEWED_POLICIES_SHA256 = oldHash;
    if (db) await db.$disconnect();
    if (dir) await rm(dir, { recursive: true });
  });
  test('requires pinned policy, verifies objects, audits transitions and preserves pins', async () => {
    const f = await fixture('review-live');
    const f2 = await fixture('review-live', '#aa5533');
    const docs = [f, f2].map(x => ({
      artwork: x.approved,
      slots: Object.fromEntries(x.policy.slots),
    }));
    const bytes = Buffer.from(JSON.stringify(docs));
    const file = join(dir, 'reviewed.json');
    await writeFile(file, bytes);
    process.env.ARTWORK_REVIEWED_POLICIES_FILE = file;
    process.env.ARTWORK_REVIEWED_POLICIES_SHA256 = digest(bytes);
    await expect(registerPolicy(db, '0'.repeat(64), 'owner')).rejects.toThrow();
    const p = await registerPolicy(db, digest(Buffer.from(JSON.stringify(docs[0]))), 'owner');
    const p2 = await registerPolicy(db, digest(Buffer.from(JSON.stringify(docs[1]))), 'owner');
    const first = await ingestReviewed(db, store, p.id, f.submissions, 'owner');
    expect(
      (await db.artwork_versions.findUniqueOrThrow({ where: { id: first.versionId } })).status,
    ).toBe('draft');
    const source = await db.artwork_versions.findUniqueOrThrow({ where: { id: first.versionId } });
    const incomplete = await db.artwork_versions.create({
      data: {
        asset_id: first.assetId,
        version_number: 2,
        policy_id: p.id,
        master_storage_ref: source.master_storage_ref,
        master_sha256: source.master_sha256,
        width: source.width,
        height: source.height,
        alpha_channel: source.alpha_channel,
      },
    });
    await expect(approveVersion(db, store, incomplete.id, 'owner')).rejects.toThrow(
      'Incomplete variant coverage',
    );
    const corrupt = new Proxy(store, {
      get(target, key) {
        if (key === 'get') return async () => Buffer.from('corrupted');
        return Reflect.get(target, key);
      },
    });
    await expect(approveVersion(db, corrupt, first.versionId, 'owner')).rejects.toThrow();
    const missing = new Proxy(store, {
      get(target, key) {
        if (key === 'head')
          return async () => {
            throw new Error('storage unavailable');
          };
        return Reflect.get(target, key);
      },
    });
    await expect(approveVersion(db, missing, first.versionId, 'owner')).rejects.toThrow();
    let changed = false;
    const racing = new Proxy(store, {
      get(target, key) {
        if (key === 'get')
          return async (k: string, signal?: AbortSignal) => {
            if (!changed) {
              changed = true;
              await db.artwork_assets.update({
                where: { id: first.assetId },
                data: { status: 'retired' },
              });
            }
            return target.get(k, signal);
          };
        return Reflect.get(target, key);
      },
    });
    await expect(approveVersion(db, racing, first.versionId, 'owner')).rejects.toThrow();
    await db.artwork_assets.update({ where: { id: first.assetId }, data: { status: 'draft' } });
    const rev = await db.artwork_revision.findUniqueOrThrow({ where: { id: 1 } });
    const failingAudit = new Proxy(db, {
      get(target, key) {
        if (key === '$transaction')
          return (work: (tx: unknown) => Promise<unknown>, options: unknown) =>
            target.$transaction(
              async tx =>
                work(
                  new Proxy(tx, {
                    get(t, k) {
                      if (k === 'artwork_lifecycle_events')
                        return {
                          create: async () => {
                            throw new Error('audit unavailable');
                          },
                        };
                      return Reflect.get(t, k);
                    },
                  }),
                ),
              options as never,
            );
        return Reflect.get(target, key);
      },
    });
    await expect(approveVersion(failingAudit, store, first.versionId, 'owner')).rejects.toThrow();
    expect(
      (await db.artwork_versions.findUniqueOrThrow({ where: { id: first.versionId } })).status,
    ).toBe('draft');
    expect(
      (await db.artwork_assets.findUniqueOrThrow({ where: { id: first.assetId } })).status,
    ).toBe('draft');
    expect((await db.artwork_revision.findUniqueOrThrow({ where: { id: 1 } })).revision).toBe(
      rev.revision,
    );
    const approvals = await Promise.allSettled([
      approveVersion(db, store, first.versionId, 'owner'),
      approveVersion(db, store, first.versionId, 'owner'),
    ]);
    expect(approvals.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect((await db.artwork_revision.findUniqueOrThrow({ where: { id: 1 } })).revision).toBe(
      rev.revision + BigInt(1),
    );
    expect(
      await db.artwork_lifecycle_events.count({
        where: { version_id: first.versionId, action: 'version_approved', actor_uid: 'owner' },
      }),
    ).toBe(1);
    const a = await db.artwork_assignments.create({
      data: {
        role: 'scene',
        global_slot: 'home.hero',
        asset_id: first.assetId,
        version_id: first.versionId,
        created_by_uid: 'owner',
      },
    });
    await publishReviewed(db, store, a.id, false, null, 'owner');
    const derivative = await db.artwork_derivatives.findFirstOrThrow({
      where: { variant: { version_id: first.versionId } },
    });
    expect((await assignmentPreview(db, store, a.id, derivative.id)).url).toContain('X-Amz-');
    await expect(store.signDerivative(source.master_storage_ref, 120)).rejects.toThrow();

    const second = await ingestReviewed(db, store, p2.id, f2.submissions, 'owner');
    await approveVersion(db, store, second.versionId, 'owner');
    const b = await db.artwork_assignments.create({
      data: {
        role: 'scene',
        global_slot: 'home.hero',
        asset_id: second.assetId,
        version_id: second.versionId,
      },
    });
    await expect(publishReviewed(db, store, b.id, false, null, 'owner')).rejects.toThrow();
    await publishReviewed(db, store, b.id, false, a.id, 'owner');
    expect(
      (await db.artwork_assignments.findUniqueOrThrow({ where: { id: a.id } })).version_id,
    ).toBe(first.versionId);
    await changeRetirement(db, undefined, 'version', first.versionId, false, 'owner');
    await expect(publishReviewed(db, store, a.id, true, b.id, 'owner')).rejects.toThrow();
    await changeRetirement(db, store, 'version', first.versionId, true, 'owner');
    expect(
      (await db.artwork_versions.findUniqueOrThrow({ where: { id: first.versionId } })).status,
    ).toBe('superseded');
    expect(
      (await db.artwork_versions.findUniqueOrThrow({ where: { id: second.versionId } })).status,
    ).toBe('approved');
    await publishReviewed(db, store, a.id, true, b.id, 'owner');
    await retireAssignment(db, a.id, 'owner');
    await expect(assignmentPreview(db, store, a.id, derivative.id)).rejects.toThrow();
    await changeRetirement(db, undefined, 'asset', first.assetId, false, 'owner');
    await restoreAsset(db, store, first.assetId, first.versionId, 'owner');
    const events = await db.artwork_assignment_events.findMany({ where: { assignment_id: a.id } });
    expect(events.map(e => e.event)).toEqual(
      expect.arrayContaining(['published', 'retired', 'rolled_back']),
    );
  });

  test('restores historical and latest versions safely during concurrent lifecycle changes', async () => {
    const fixtures = await Promise.all([
      fixture('restore-race', '#112233'),
      fixture('restore-race', '#334455'),
      fixture('restore-race', '#556677'),
      fixture('restore-race', '#778899'),
    ]);
    const docs = fixtures.map(f => ({
      artwork: f.approved,
      slots: Object.fromEntries(f.policy.slots),
    }));
    const bytes = Buffer.from(JSON.stringify(docs));
    const file = join(dir, 'restore-reviewed.json');
    await writeFile(file, bytes);
    process.env.ARTWORK_REVIEWED_POLICIES_FILE = file;
    process.env.ARTWORK_REVIEWED_POLICIES_SHA256 = digest(bytes);
    const versions = [];
    for (let i = 0; i < fixtures.length; i++) {
      const policy = await registerPolicy(
        db,
        digest(Buffer.from(JSON.stringify(docs[i]))),
        'owner',
      );
      const version = await ingestReviewed(db, store, policy.id, fixtures[i].submissions, 'owner');
      versions.push(version);
      if (i < 3) await approveVersion(db, store, version.versionId, 'owner');
    }
    const [first, second, third, fourth] = versions;
    const pin = await db.artwork_assignments.create({
      data: {
        role: 'scene',
        global_slot: 'home.hero',
        asset_id: first.assetId,
        version_id: first.versionId,
      },
    });
    await publishReviewed(db, store, pin.id, false, null, 'owner');
    for (const version of [first, second, third])
      await changeRetirement(db, undefined, 'version', version.versionId, false, 'owner');

    // A newer reviewed version is retired too. Restoring the oldest keeps it historical.
    await changeRetirement(db, store, 'version', first.versionId, true, 'owner');
    const status = async (id: number) =>
      (await db.artwork_versions.findUniqueOrThrow({ where: { id } })).status;
    expect(await status(first.versionId)).toBe('superseded');
    await changeRetirement(db, undefined, 'version', first.versionId, false, 'owner');
    const revision = (await db.artwork_revision.findUniqueOrThrow({ where: { id: 1 } })).revision;
    const restores = await Promise.allSettled([
      changeRetirement(db, store, 'version', second.versionId, true, 'owner'),
      changeRetirement(db, store, 'version', third.versionId, true, 'owner'),
    ]);
    expect(restores.every(r => r.status === 'fulfilled')).toBe(true);
    expect(await status(second.versionId)).toBe('superseded');
    expect(await status(third.versionId)).toBe('approved');

    const concurrent = await Promise.allSettled([
      changeRetirement(db, store, 'version', first.versionId, true, 'owner'),
      approveVersion(db, store, fourth.versionId, 'owner'),
    ]);
    expect(concurrent.every(r => r.status === 'fulfilled')).toBe(true);
    expect(await status(first.versionId)).toBe('superseded');
    expect(await status(third.versionId)).toBe('superseded');
    expect(await status(fourth.versionId)).toBe('approved');
    expect(
      await db.artwork_versions.count({ where: { asset_id: first.assetId, status: 'approved' } }),
    ).toBe(1);
    expect((await db.artwork_revision.findUniqueOrThrow({ where: { id: 1 } })).revision).toBe(
      revision + BigInt(4),
    );
    expect(
      await db.artwork_lifecycle_events.count({
        where: {
          version_id: second.versionId,
          action: 'version_restored',
          from_status: 'retired',
          to_status: 'superseded',
        },
      }),
    ).toBe(1);
    expect(
      await db.artwork_lifecycle_events.count({
        where: {
          version_id: third.versionId,
          action: 'version_restored',
          from_status: 'retired',
          to_status: 'approved',
        },
      }),
    ).toBe(1);
    expect(await db.artwork_assignments.findUniqueOrThrow({ where: { id: pin.id } })).toMatchObject(
      {
        version_id: first.versionId,
        status: 'published',
      },
    );
    const replacement = await db.artwork_assignments.create({
      data: {
        role: 'scene',
        global_slot: 'home.hero',
        asset_id: fourth.assetId,
        version_id: fourth.versionId,
      },
    });
    await publishReviewed(db, store, replacement.id, false, pin.id, 'owner');
    await publishReviewed(db, store, pin.id, true, replacement.id, 'owner');
    expect(await db.artwork_assignments.findUniqueOrThrow({ where: { id: pin.id } })).toMatchObject(
      {
        version_id: first.versionId,
        status: 'published',
      },
    );
  });
});
