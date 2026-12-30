import express from 'express';
import { Server } from 'node:http';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { artworkAuthorization } from '../../src/Artwork/authorization';
import { artworkRouter } from '../../src/Routes/artwork';

jest.mock('../../src/Firebase/firebase', () => ({ admin: {} }));
const live = process.env.ARTWORK_INGEST_LIVE === '1' ? describe : describe.skip;

live('current assignment against isolated PostgreSQL', () => {
  let db: PrismaClient;
  let server: Server;
  let base: string;
  let cases: {
    type: string;
    targetId: string;
    role: string;
    column: string;
    value: string | number;
  }[];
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
    await db.users.createMany({
      data: [
        {
          uid: 'lookup-owner',
          email: 'lookup-owner@example.invalid',
          user_name: 'lookup-owner',
          age: 25,
        },
        {
          uid: 'lookup-admin',
          email: 'lookup-admin@example.invalid',
          user_name: 'lookup-admin',
          age: 25,
        },
        {
          uid: 'lookup-outsider',
          email: 'lookup-outsider@example.invalid',
          user_name: 'lookup-outsider',
          age: 25,
        },
      ],
    });
    await db.admin_access_grants.create({
      data: { uid: 'lookup-admin', granted_by_uid: 'lookup-owner' },
    });
    const category = await db.categories.create({ data: { cat_name: 'Lookup category' } });
    const style = await db.styles.create({
      data: { style_name: 'Lookup style', cat_id: category.id },
    });
    const beer = await db.beers.create({
      data: { name: 'Lookup beer', cat_id: category.id, style_id: style.id },
    });
    const brewery = await db.breweries.create({
      data: { name: 'Lookup brewery', descript: 'Synthetic' },
    });
    const collection = await db.collections.create({
      data: { name: 'Lookup collection', difficulty: 1, description: 'Synthetic' },
    });
    cases = [
      { type: 'beer', targetId: String(beer.id), role: 'scene', column: 'beer_id', value: beer.id },
      {
        type: 'style',
        targetId: String(style.id),
        role: 'glassware',
        column: 'style_id',
        value: style.id,
      },
      {
        type: 'category',
        targetId: String(category.id),
        role: 'scene',
        column: 'category_id',
        value: category.id,
      },
      {
        type: 'brewery',
        targetId: String(brewery.id),
        role: 'scene',
        column: 'brewery_id',
        value: brewery.id,
      },
      {
        type: 'collection',
        targetId: String(collection.id),
        role: 'collection_stamp',
        column: 'collection_id',
        value: collection.id,
      },
      { type: 'avatar', targetId: 'AV-13', role: 'avatar', column: 'avatar_id', value: 'AV-13' },
      {
        type: 'global',
        targetId: 'app.icon',
        role: 'icon',
        column: 'global_slot',
        value: 'app.icon',
      },
    ];
    const app = express();
    const authorize = artworkAuthorization(
      () => db,
      async uid => ({ uid }),
      () => 'lookup-owner',
    );
    app.use(
      '/admin/artwork',
      artworkRouter(() => db, undefined, authorize),
    );
    await new Promise<void>(resolve => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No listener');
    base = 'http://127.0.0.1:' + address.port + '/admin/artwork/assignments/current';
  });
  afterAll(async () => {
    if (server)
      await new Promise<void>((resolve, reject) => server.close(e => (e ? reject(e) : resolve())));
    if (db) await db.$disconnect();
  });
  const call = (type: string, targetId: string, role: string, uid = 'lookup-admin') =>
    fetch(base + '?' + new URLSearchParams({ targetType: type, targetId, role }), {
      headers: { Authorization: 'Bearer ' + uid },
    });
  const asset = async (role: string, title: string) => {
    const a = await db.artwork_assets.create({ data: { role, title } });
    const v = await db.artwork_versions.create({
      data: {
        asset_id: a.id,
        version_number: 1,
        master_sha256: 'a'.repeat(64),
        width: 10,
        height: 10,
      },
    });
    return { a, v };
  };
  test('finds only the published pin across assets for every target type', async () => {
    for (const c of cases) {
      expect(await (await call(c.type, c.targetId, c.role)).json()).toEqual({ current: null });
      const other = await asset(c.role, 'Unpublished');
      const pin = await asset(c.role, 'Published ' + c.type);
      const data = { role: c.role, [c.column]: c.value };
      await db.artwork_assignments.create({
        data: { ...data, asset_id: other.a.id, version_id: other.v.id },
      });
      const published = await db.artwork_assignments.create({
        data: {
          ...data,
          asset_id: pin.a.id,
          version_id: pin.v.id,
          status: 'published',
          placement: { x: 0.25 },
        },
      });
      const response = await call(c.type, c.targetId, c.role, 'lookup-owner');
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        current: {
          id: published.id,
          assetId: pin.a.id,
          versionId: pin.v.id,
          versionNumber: 1,
          role: c.role,
          placement: { x: 0.25 },
          assetTitle: 'Published ' + c.type,
        },
      });
    }
  });
  test('denies a revoked grant and a claim-only identity', async () => {
    const c = cases[0];
    expect((await call(c.type, c.targetId, c.role)).status).toBe(200);
    expect((await call(c.type, c.targetId, c.role, 'lookup-outsider')).status).toBe(403);
    await db.admin_access_grants.delete({ where: { uid: 'lookup-admin' } });
    expect((await call(c.type, c.targetId, c.role)).status).toBe(403);
  });
});
