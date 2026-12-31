import { spawnSync } from 'node:child_process';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import sharp from 'sharp';
import { ArtworkIngestion, ArtworkObjectStore, ApprovedArtwork } from '../../src/Artwork/ingestion';
import { ArtworkStorage, artworkStorageConfig } from '../../src/Artwork/storage';
import {
  publishAssignment,
  retireAssignment,
  retireVersion,
  rollbackToAssignment,
} from '../../src/Artwork/assignments';
import { digest, fixture } from './ingestionFixtures';

const live = process.env.ARTWORK_INGEST_LIVE === '1' ? describe : describe.skip;
jest.setTimeout(120000);
let db: PrismaClient;
let store: ArtworkStorage;
live('owned PostgreSQL and RustFS ingestion', () => {
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL || 'invalid:');
    const tag = process.env.ARTWORK_INGEST_RUN || '';
    if (
      !/^[a-f0-9]{16}$/.test(tag) ||
      url.protocol !== 'postgresql:' ||
      url.hostname !== '127.0.0.1' ||
      !url.port ||
      ['54329', '5432', '54339'].includes(url.port) ||
      url.pathname !== `/artwork_ingest_${tag}` ||
      url.username !== 'artwork_test' ||
      url.search ||
      url.hash
    )
      throw new Error('Isolated ingestion database required');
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
  });
  afterAll(async () => {
    if (db) await db.$disconnect();
  });

  test('measures transaction and identity lock retention during delayed storage', async () => {
    const f = await fixture('live-timing');
    const durations: number[] = [];
    const transaction = db.$transaction.bind(db) as unknown as (
      ...args: unknown[]
    ) => Promise<unknown>;
    const timedDb = new Proxy(db, {
      get(target, property) {
        if (property !== '$transaction') return Reflect.get(target, property);
        return async (...args: unknown[]) => {
          const start = performance.now();
          try {
            return await transaction(...args);
          } finally {
            durations.push(performance.now() - start);
          }
        };
      },
    });
    let entered!: () => void;
    const uploading = new Promise<void>(resolve => {
      entered = resolve;
    });
    let delayed = false;
    const slow: ArtworkObjectStore = {
      put: async (key, bytes, type) => {
        if (!delayed) {
          delayed = true;
          entered();
          await new Promise(resolve => setTimeout(resolve, 600));
        }
        await store.put(key, bytes, type);
      },
      head: key => store.head(key),
      get: key => store.get(key),
    };
    const result = new ArtworkIngestion(timedDb, slow, f.policy).ingest(
      f.identity,
      f.submissions,
      'tester',
    );
    await uploading;
    const probeStart = performance.now();
    const [probe] = await db.$queryRaw<
      { acquired: boolean }[]
    >`SELECT pg_try_advisory_xact_lock(hashtextextended(${`artwork-ingest:${f.identity}`}, 0)) AS acquired`;
    const probeMs = performance.now() - probeStart;
    const lockStart = performance.now();
    await db.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`artwork-ingest:${f.identity}`}, 0))::text`;
    const lockWaitMs = performance.now() - lockStart;
    await result;
    console.log(
      'INGEST_TIMING',
      JSON.stringify({
        transactionMs: durations.map(Math.round),
        lockAvailableDuringUpload: probe.acquired,
        probeMs: Math.round(probeMs),
        lockWaitMs: Math.round(lockWaitMs),
        storageDelayMs: 600,
      }),
    );
    expect(probe.acquired).toBe(true);
  });

  test('bounds whole ingestions across independent identities', async () => {
    const fixtures = await Promise.all(
      ['live-bound-a', 'live-bound-b', 'live-bound-c'].map(id => fixture(id)),
    );
    const policy = {
      ...fixtures[0].policy,
      approved: new Map(fixtures.map(f => [f.identity, f.approved])),
    };
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const bothUploading = new Promise<void>(resolve => {
      entered = resolve;
    });
    let count = 0;
    const slow: ArtworkObjectStore = {
      put: async (key, bytes, type, signal) => {
        if (++count === 2) entered();
        await gate;
        await store.put(key, bytes, type, signal);
      },
      head: (key, signal) => store.head(key, signal),
      get: (key, signal) => store.get(key, signal),
    };
    const ingest = new ArtworkIngestion(db, slow, policy);
    const first = ingest.ingest(fixtures[0].identity, fixtures[0].submissions, 'tester');
    const second = ingest.ingest(fixtures[1].identity, fixtures[1].submissions, 'tester');
    try {
      await bothUploading;
      await expect(
        ingest.ingest(fixtures[2].identity, fixtures[2].submissions, 'tester'),
      ).rejects.toThrow('ingestion busy');
    } finally {
      release();
    }
    expect(await Promise.all([first, second])).toHaveLength(2);
  });

  test('times out storage requests with one retry and allows a subsequent ingestion', async () => {
    const f = await fixture('live-timeout');
    let attempts = 0;
    const stalled: ArtworkObjectStore = {
      put: async (_key, _bytes, _type, signal) => {
        attempts++;
        await new Promise<void>((_, reject) =>
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
      },
      head: (key, signal) => store.head(key, signal),
      get: (key, signal) => store.get(key, signal),
    };
    await expect(
      new ArtworkIngestion(db, stalled, f.policy, 40).ingest(f.identity, f.submissions, 'tester'),
    ).rejects.toThrow();
    expect(attempts).toBe(2);
    expect(
      await db.artwork_versions.count({
        where: { asset: { provenance_source_ref: { startsWith: f.identity + '|' } } },
      }),
    ).toBe(0);
    const retry = await new ArtworkIngestion(db, store, f.policy).ingest(
      f.identity,
      f.submissions,
      'tester',
    );
    expect(retry.reused).toBe(false);
  });

  test('retries a transient storage timeout within the same ingestion', async () => {
    const f = await fixture('live-transient-timeout');
    let attempts = 0;
    const flaky: ArtworkObjectStore = {
      put: async (key, bytes, type, signal) => {
        if (++attempts === 1)
          await new Promise<void>((_, reject) =>
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
          );
        await store.put(key, bytes, type, signal);
      },
      head: (key, signal) => store.head(key, signal),
      get: (key, signal) => store.get(key, signal),
    };
    const result = await new ArtworkIngestion(db, flaky, f.policy, 40).ingest(
      f.identity,
      f.submissions,
      'tester',
    );
    expect(result.reused).toBe(false);
    expect(attempts).toBe(5);
  });

  test('reuses a committed draft after an ambiguous finalization response', async () => {
    const f = await fixture('live-ambiguous');
    const transaction = db.$transaction.bind(db) as unknown as (
      ...args: unknown[]
    ) => Promise<unknown>;
    let count = 0;
    const ambiguousDb = new Proxy(db, {
      get(target, property) {
        if (property !== '$transaction') return Reflect.get(target, property);
        return async (...args: unknown[]) => {
          const result = await transaction(...args);
          if (++count === 2) throw new Error('simulated lost commit response');
          return result;
        };
      },
    });
    await expect(
      new ArtworkIngestion(ambiguousDb, store, f.policy).ingest(
        f.identity,
        f.submissions,
        'tester',
      ),
    ).rejects.toThrow('lost commit response');
    const retry = await new ArtworkIngestion(db, store, f.policy).ingest(
      f.identity,
      f.submissions,
      'tester',
    );
    expect(retry.reused).toBe(true);
    const version = await db.artwork_versions.findUniqueOrThrow({ where: { id: retry.versionId } });
    expect(version.status).toBe('draft');
    expect(await store.get(version.master_storage_ref)).toEqual(f.bytes);
    expect(await db.artwork_versions.count({ where: { asset_id: retry.assetId } })).toBe(1);
  });

  test('rechecks asset retirement after storage and preserves the previous version', async () => {
    const first = await fixture('live-retire-upload');
    const original = await new ArtworkIngestion(db, store, first.policy).ingest(
      first.identity,
      first.submissions,
      'tester',
    );
    const next = await fixture('live-retire-upload', '#aa5533');
    let entered!: () => void;
    let release!: () => void;
    const uploading = new Promise<void>(resolve => {
      entered = resolve;
    });
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const slow: ArtworkObjectStore = {
      put: async (key, bytes, type, signal) => {
        entered();
        await gate;
        await store.put(key, bytes, type, signal);
      },
      head: (key, signal) => store.head(key, signal),
      get: (key, signal) => store.get(key, signal),
    };
    const result = new ArtworkIngestion(db, slow, next.policy).ingest(
      next.identity,
      next.submissions,
      'tester',
    );
    await uploading;
    try {
      await db.artwork_assets.update({
        where: { id: original.assetId },
        data: { status: 'retired' },
      });
    } finally {
      release();
    }
    await expect(result).rejects.toThrow('conflicts with approval');
    expect(await db.artwork_versions.count({ where: { asset_id: original.assetId } })).toBe(1);
    const version = await db.artwork_versions.findUniqueOrThrow({
      where: { id: original.versionId },
    });
    expect(await store.get(version.master_storage_ref)).toEqual(first.bytes);
  });

  test('recovers after process termination between object writes and finalization', async () => {
    const f = await fixture('live-process-interrupt');
    const child = spawnSync(process.execPath, ['scripts/test-artwork-ingestion-interrupt.cjs'], {
      cwd: process.cwd(),
      env: process.env,
      encoding: 'utf8',
      timeout: 30000,
    });
    expect(child.signal).toBe('SIGKILL');
    const lastKey = child.stdout.trim();
    expect(lastKey).toMatch(/^artwork\/assets\/\d+\/versions\/\d+\/derivatives\//);
    const written = await store.get(lastKey);
    expect(written.length).toBeGreaterThan(0);
    expect(
      await db.artwork_versions.count({
        where: { asset: { provenance_source_ref: { startsWith: f.identity + '|' } } },
      }),
    ).toBe(0);
    const retry = await new ArtworkIngestion(db, store, f.policy).ingest(
      f.identity,
      f.submissions,
      'tester',
    );
    expect(retry.reused).toBe(false);
    expect(await store.get(lastKey)).toEqual(written);
  });

  test('creates complete drafts, verifies bytes and serializes duplicate submissions', async () => {
    const f = await fixture('live-scene');
    const ingest = new ArtworkIngestion(db, store, f.policy);
    const results = await Promise.all([
      ingest.ingest(f.identity, f.submissions, 'tester'),
      ingest.ingest(f.identity, f.submissions, 'tester'),
    ]);
    expect(results[0].versionId).toBe(results[1].versionId);
    expect(results.filter(r => r.reused)).toHaveLength(1);
    const version = await db.artwork_versions.findUniqueOrThrow({
      where: { id: results[0].versionId },
      include: { variants: { include: { derivatives: true } }, assignments: true },
    });
    expect(version.status).toBe('draft');
    expect(version.assignments).toHaveLength(0);
    expect(await store.get(version.master_storage_ref)).toEqual(f.bytes);
    expect(version.master_sha256).toBe(digest(f.bytes));
    expect(version.variants[0].derivatives.map(d => d.width).sort((a, b) => a - b)).toEqual([
      16, 32, 48,
    ]);
    for (const d of version.variants[0].derivatives) {
      const bytes = await store.get(d.storage_ref);
      expect(digest(bytes)).toBe(d.sha256);
      expect(bytes.length).toBe(d.byte_size);
      expect(await sharp(bytes).metadata()).toMatchObject({
        width: d.width,
        height: d.height,
        format: 'png',
        hasAlpha: true,
      });
    }
    // Explicitly create a published pin to exercise preservation on replacement.
    await db.artwork_assets.update({
      where: { id: results[0].assetId },
      data: { status: 'approved' },
    });
    await db.artwork_versions.update({ where: { id: version.id }, data: { status: 'approved' } });
    const pin = await db.artwork_assignments.create({
      data: {
        asset_id: results[0].assetId,
        version_id: version.id,
        role: 'scene',
        global_slot: 'global.scene.default',
        status: 'draft',
      },
    });
    await publishAssignment(db, pin.id, 'tester');
    const next = await fixture('live-scene', '#aa5533');
    const replacement = await new ArtworkIngestion(db, store, next.policy).ingest(
      next.identity,
      next.submissions,
      'tester',
    );
    expect(replacement.assetId).toBe(results[0].assetId);
    expect(replacement.versionId).not.toBe(version.id);
    expect(await db.artwork_assignments.findUniqueOrThrow({ where: { id: pin.id } })).toMatchObject(
      { version_id: version.id, status: 'published' },
    );
    expect(await store.get(version.master_storage_ref)).toEqual(f.bytes);
  });

  test('creates a new draft after retirement without changing history or pinned objects', async () => {
    const f = await fixture('live-retirement');
    const ingest = new ArtworkIngestion(db, store, f.policy);
    const first = await ingest.ingest(f.identity, f.submissions, 'tester');
    await db.artwork_assets.update({ where: { id: first.assetId }, data: { status: 'approved' } });
    await db.artwork_versions.update({
      where: { id: first.versionId },
      data: { status: 'approved' },
    });
    expect(await ingest.ingest(f.identity, f.submissions, 'tester')).toMatchObject({
      versionId: first.versionId,
      reused: true,
    });
    const pin = await db.artwork_assignments.create({
      data: {
        asset_id: first.assetId,
        version_id: first.versionId,
        role: 'scene',
        global_slot: 'home.hero',
        status: 'draft',
      },
    });
    await publishAssignment(db, pin.id, 'tester');
    await retireVersion(db, first.versionId);
    const retired = await db.artwork_versions.findUniqueOrThrow({
      where: { id: first.versionId },
      include: { variants: { include: { derivatives: true } } },
    });
    expect(retired.status).toBe('retired');

    const [next, duplicate] = await Promise.all([
      ingest.ingest(f.identity, f.submissions, 'tester'),
      ingest.ingest(f.identity, f.submissions, 'tester'),
    ]);
    expect(next.versionId).toBe(duplicate.versionId);
    expect(next.versionId).not.toBe(first.versionId);
    expect([next.reused, duplicate.reused].sort()).toEqual([false, true]);
    const draft = await db.artwork_versions.findUniqueOrThrow({ where: { id: next.versionId } });
    expect(draft).toMatchObject({ asset_id: first.assetId, status: 'draft', version_number: 2 });
    expect(draft.master_storage_ref).not.toBe(retired.master_storage_ref);
    expect(await db.artwork_assignments.findUniqueOrThrow({ where: { id: pin.id } })).toMatchObject(
      {
        version_id: first.versionId,
        status: 'published',
      },
    );
    expect(await store.get(retired.master_storage_ref)).toEqual(f.bytes);
    for (const derivative of retired.variants[0].derivatives) {
      expect(digest(await store.get(derivative.storage_ref))).toBe(derivative.sha256);
    }
    await retireAssignment(db, pin.id, 'tester');
    await expect(rollbackToAssignment(db, pin.id, 'tester')).rejects.toThrow();

    // Superseded versions remain available for explicit rollback, never for ingestion reuse.
    await db.artwork_versions.update({ where: { id: draft.id }, data: { status: 'superseded' } });
    const replacement = await ingest.ingest(f.identity, f.submissions, 'tester');
    expect(replacement).toMatchObject({ assetId: first.assetId, reused: false });
    expect(replacement.versionId).not.toBe(draft.id);
    expect(
      await db.artwork_versions.findUniqueOrThrow({ where: { id: replacement.versionId } }),
    ).toMatchObject({
      status: 'draft',
      version_number: 3,
    });
    expect(
      await db.artwork_versions.findUniqueOrThrow({ where: { id: first.versionId } }),
    ).toMatchObject({ status: 'retired' });
    expect(await db.artwork_assignments.findUniqueOrThrow({ where: { id: pin.id } })).toMatchObject(
      {
        version_id: first.versionId,
        status: 'retired',
      },
    );
    await db.artwork_assets.update({ where: { id: first.assetId }, data: { status: 'retired' } });
    await expect(ingest.ingest(f.identity, f.submissions, 'tester')).rejects.toThrow(
      'conflicts with approval',
    );
  });

  test('rolls back database on storage failure and safely retries without deleting objects', async () => {
    const f = await fixture('live-storage-failure');
    const written: string[] = [];
    const failing: ArtworkObjectStore = {
      put: async (key, bytes, type) => {
        if (written.length === 2) throw new Error('injected storage failure');
        await store.put(key, bytes, type);
        written.push(key);
      },
      head: key => store.head(key),
      get: key => store.get(key),
    };
    await expect(
      new ArtworkIngestion(db, failing, f.policy).ingest(f.identity, f.submissions, 'tester'),
    ).rejects.toThrow('injected storage failure');
    expect(
      await db.artwork_assets.count({
        where: { provenance_source_ref: { startsWith: `${f.identity}|` } },
      }),
    ).toBe(1);
    expect(
      await db.artwork_versions.count({
        where: { asset: { provenance_source_ref: { startsWith: `${f.identity}|` } } },
      }),
    ).toBe(0);
    for (const key of written) expect((await store.get(key)).length).toBeGreaterThan(0);
    const retry = await new ArtworkIngestion(db, store, f.policy).ingest(
      f.identity,
      f.submissions,
      'tester',
    );
    expect(retry.reused).toBe(false);
    expect(
      (await db.artwork_versions.findUniqueOrThrow({ where: { id: retry.versionId } })).status,
    ).toBe('draft');
  });

  test('uses only the reviewed focal point for cover crops', async () => {
    const f = await fixture('live-cover');
    const red = await sharp({
      create: { width: 32, height: 32, channels: 3, background: '#ff0000' },
    })
      .png()
      .toBuffer();
    const blue = await sharp({
      create: { width: 32, height: 32, channels: 3, background: '#0000ff' },
    })
      .png()
      .toBuffer();
    const bytes = await sharp({
      create: { width: 64, height: 32, channels: 3, background: '#000000' },
    })
      .composite([
        { input: red, left: 0, top: 0 },
        { input: blue, left: 32, top: 0 },
      ])
      .png()
      .toBuffer();
    const sha256 = digest(bytes);
    f.approved.variants.day.sha256 = sha256;
    const entry = {
      ...f.entry,
      sha256,
      asset_id: `sha256:${sha256}`,
      byte_size: bytes.length,
      height: 32,
      alpha_channel: (await sharp(bytes).metadata()).hasAlpha === true,
      transparent_pixels: false,
    };
    const policy = {
      ...f.policy,
      slots: new Map([
        [
          'home.hero',
          {
            role: 'scene' as const,
            width: 8,
            height: 8,
            fit: 'cover' as const,
            focal: { x: 1, y: 0.5 },
          },
        ],
      ]),
    };
    const result = await new ArtworkIngestion(db, store, policy).ingest(
      f.identity,
      { day: { entry, bytes } },
      'tester',
    );
    const version = await db.artwork_versions.findUniqueOrThrow({
      where: { id: result.versionId },
      include: { variants: { include: { derivatives: true } } },
    });
    for (const d of version.variants[0].derivatives) {
      const pixels = await sharp(await store.get(d.storage_ref))
        .removeAlpha()
        .raw()
        .toBuffer();
      expect([...pixels.subarray(0, 3)]).toEqual([0, 0, 255]);
    }
  });

  test('rolls back on a real database error after storage writes and retries', async () => {
    const f = await fixture('live-db-failure');
    const written: string[] = [];
    const tracking: ArtworkObjectStore = {
      put: async (k, b, t) => {
        await store.put(k, b, t);
        written.push(k);
      },
      head: k => store.head(k),
      get: k => store.get(k),
    };
    await db.$executeRawUnsafe(`CREATE FUNCTION ingest_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF EXISTS (SELECT 1 FROM artwork_variants v JOIN artwork_versions w ON w.id = v.version_id WHERE v.id = NEW.variant_id AND w.created_by_uid = 'fail-db') THEN
        RAISE EXCEPTION 'injected ingestion database failure'; END IF; RETURN NEW; END $$`);
    try {
      await db.$executeRawUnsafe(
        'CREATE TRIGGER ingest_test_fail BEFORE INSERT ON artwork_derivatives FOR EACH ROW EXECUTE FUNCTION ingest_test_fail()',
      );
      await expect(
        new ArtworkIngestion(db, tracking, f.policy).ingest(f.identity, f.submissions, 'fail-db'),
      ).rejects.toThrow();
      expect(written.length).toBeGreaterThan(0);
      expect(
        await db.artwork_assets.count({
          where: { provenance_source_ref: { startsWith: `${f.identity}|` } },
        }),
      ).toBe(1);
      expect(
        await db.artwork_versions.count({
          where: { asset: { provenance_source_ref: { startsWith: `${f.identity}|` } } },
        }),
      ).toBe(0);
      for (const k of written) expect((await store.get(k)).length).toBeGreaterThan(0);
      expect(
        (
          await new ArtworkIngestion(db, store, f.policy).ingest(
            f.identity,
            f.submissions,
            'tester',
          )
        ).reused,
      ).toBe(false);
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS ingest_test_fail ON artwork_derivatives');
      await db.$executeRawUnsafe('DROP FUNCTION ingest_test_fail()');
    }
  });

  test('fits curated avatars and returns local previews without storing them', async () => {
    const f = await fixture('AV-01');
    const square = await sharp({
      create: { width: 800, height: 800, channels: 4, background: '#123456' },
    })
      .png()
      .toBuffer();
    const bytes = await sharp({
      create: {
        width: 1024,
        height: 1024,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    })
      .composite([{ input: square, left: 112, top: 112 }])
      .png()
      .toBuffer();
    const sha256 = digest(bytes);
    const approved: ApprovedArtwork = {
      ...f.approved,
      role: 'avatar',
      variants: {
        day: { sha256, sourceId: 'synthetic-source', slot: 'avatar.circle' },
        night: { sha256, sourceId: 'synthetic-source', slot: 'avatar.circle' },
      },
    };
    const entry = {
      ...f.entry,
      sha256,
      asset_id: `sha256:${sha256}`,
      byte_size: bytes.length,
      width: 1024,
      height: 1024,
      candidate_role: 'avatar',
      proposed_slot: 'avatar.circle',
    };
    const policy = {
      approved: new Map([['AV-01', approved]]),
      slots: new Map([
        [
          'avatar.circle',
          { role: 'avatar' as const, width: 64, height: 64, fit: 'contain' as const },
        ],
      ]),
    };
    const result = await new ArtworkIngestion(db, store, policy).ingest(
      'AV-01',
      { day: { entry, bytes }, night: { entry: { ...entry, variant_theme: 'night' }, bytes } },
      'tester',
    );
    const preview = result.previews.day;
    if (!preview) throw new Error('Expected Day preview');
    expect(await sharp(preview).metadata()).toMatchObject({ width: 256, height: 256 });
    const version = await db.artwork_versions.findUniqueOrThrow({
      where: { id: result.versionId },
      include: { variants: { include: { derivatives: true } } },
    });
    expect(await store.get(version.master_storage_ref)).toEqual(bytes);
    expect(version.variants[0].derivatives.map(d => d.width).sort((a, b) => a - b)).toEqual([
      64, 128, 192,
    ]);
    for (const d of version.variants[0].derivatives) {
      const pixels = await sharp(await store.get(d.storage_ref))
        .ensureAlpha()
        .raw()
        .toBuffer();
      for (let y = 0; y < d.height; y++)
        for (let x = 0; x < d.width; x++) {
          if (pixels[(y * d.width + x) * 4 + 3]) {
            const dx = Math.abs(x + 0.5 - d.width / 2) + 0.5;
            const dy = Math.abs(y + 0.5 - d.height / 2) + 0.5;
            expect(Math.hypot(dx, dy)).toBeLessThanOrEqual(d.width * 0.4);
          }
        }
    }
  });
});
