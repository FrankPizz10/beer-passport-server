import express from 'express';
import { Server } from 'node:http';
import { PrismaClient } from '@prisma/client';
import { artworkAuthorization } from '../../src/Artwork/authorization';
import { artworkRouter } from '../../src/Routes/artwork';

jest.mock('../../src/Firebase/firebase', () => ({ admin: {} }));

describe('current published assignment lookup', () => {
  let server: Server;
  let base: string;
  let granted = true;
  const findFirst = jest.fn();
  const db = {
    users: { findUnique: jest.fn(async () => ({ id: 1 })) },
    admin_access_grants: {
      findUnique: jest.fn(async ({ where }: { where: { uid: string } }) =>
        granted && where.uid === 'admin' ? { uid: 'admin' } : null,
      ),
    },
    artwork_assignments: { findFirst },
  } as unknown as PrismaClient;
  beforeAll(async () => {
    const authorize = artworkAuthorization(
      () => db,
      async token => ({ uid: token }),
      () => 'owner',
    );
    const app = express();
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
    await new Promise<void>((resolve, reject) => server.close(e => (e ? reject(e) : resolve())));
  });
  beforeEach(() => {
    granted = true;
    findFirst.mockReset();
    findFirst.mockResolvedValue(null);
  });
  const call = (query: string, token?: string) =>
    fetch(base + '?' + query, { headers: token ? { Authorization: 'Bearer ' + token } : {} });

  test.each([
    ['beer', '12', 'scene', 'beer_id', 12],
    ['style', '13', 'glassware', 'style_id', 13],
    ['category', '14', 'scene', 'category_id', 14],
    ['brewery', '15', 'scene', 'brewery_id', 15],
    ['collection', '16', 'collection_stamp', 'collection_id', 16],
    ['avatar', 'AV-01', 'avatar', 'avatar_id', 'AV-01'],
    ['global', 'global.scene.default', 'scene', 'global_slot', 'global.scene.default'],
    ['global', 'global.stamp.generic', 'collection_stamp', 'global_slot', 'global.stamp.generic'],
    ['global', 'global.glassware.default', 'glassware', 'global_slot', 'global.glassware.default'],
    ['global', 'home.hero', 'scene', 'global_slot', 'home.hero'],
    ['global', 'passport.cover', 'passport', 'global_slot', 'passport.cover'],
    ['global', 'app.icon', 'icon', 'global_slot', 'app.icon'],
    ['global', 'app.splash', 'screen_art', 'global_slot', 'app.splash'],
    ['global', 'screen.empty_state', 'screen_art', 'global_slot', 'screen.empty_state'],
    ['global', 'screen.recovery', 'screen_art', 'global_slot', 'screen.recovery'],
  ])('queries %s %s %s across assets', async (type, targetId, role, key, value) => {
    const response = await call(
      new URLSearchParams({ targetType: type, targetId, role }).toString(),
      'admin',
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ current: null });
    expect(findFirst).toHaveBeenCalledWith({
      where: { [key as string]: value, role, status: 'published' },
      select: {
        id: true,
        asset_id: true,
        version_id: true,
        role: true,
        placement: true,
        asset: { select: { title: true } },
        version: { select: { version_number: true } },
      },
    });
  });

  test('returns the published pin from another asset with only safe metadata', async () => {
    findFirst.mockResolvedValue({
      id: 41,
      asset_id: 90,
      version_id: 93,
      role: 'scene',
      placement: { x: 0.5 },
      asset: { title: 'Published', secret: 'hidden' },
      version: { version_number: 3, master_storage_ref: 'hidden' },
    });
    const response = await call('targetType=beer&targetId=12&role=scene', 'owner');
    expect(await response.json()).toEqual({
      current: {
        id: 41,
        assetId: 90,
        versionId: 93,
        versionNumber: 3,
        role: 'scene',
        placement: { x: 0.5 },
        assetTitle: 'Published',
      },
    });
  });

  test.each([
    '',
    'targetType=beer&targetId=0&role=scene',
    'targetType=beer&targetId=2147483648&role=scene',
    'targetType=beer&targetId=01&role=scene',
    'targetType=beer&targetId=1&role=avatar',
    'targetType=brewery&targetId=1&role=glassware',
    'targetType=collection&targetId=1&role=icon',
    'targetType=avatar&targetId=AV-14&role=avatar',
    'targetType=avatar&targetId=AV-01&role=scene',
    'targetType=global&targetId=home.hero&role=icon',
    'targetType=global&targetId=unknown&role=scene',
    'targetType=__proto__&targetId=1&role=scene',
    'targetType=beer&targetId=1&targetId=2&role=scene',
    'targetType=beer&targetId=1&role=scene&assetId=2',
  ])('rejects invalid query %s', async query => {
    expect((await call(query, 'admin')).status).toBe(400);
    expect(findFirst).not.toHaveBeenCalled();
  });

  test('requires current grants and a configured owner, rejecting claim-only access', async () => {
    const query = 'targetType=beer&targetId=12&role=scene';
    expect((await call(query)).status).toBe(401);
    expect((await call(query, 'claim-only')).status).toBe(403);
    expect((await call(query, 'admin')).status).toBe(200);
    findFirst.mockClear();
    granted = false;
    const revoked = await call(query, 'admin');
    expect(revoked.status).toBe(403);
    expect(revoked.headers.get('cache-control')).toBe('no-store');
    expect(findFirst).not.toHaveBeenCalled();
    const missingOwner = artworkAuthorization(
      () => db,
      async () => ({ uid: 'admin' }),
      () => undefined,
    );
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await missingOwner(
      { headers: { authorization: 'Bearer admin' } } as never,
      res as never,
      jest.fn(),
    );
    expect(res.status).toHaveBeenCalledWith(503);
  });

  test('database failure returns unavailable and never an empty pin', async () => {
    findFirst.mockRejectedValue(new Error('database unavailable'));
    const response = await call('targetType=beer&targetId=12&role=scene', 'admin');
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: 'artwork_unavailable' } });
  });
});
