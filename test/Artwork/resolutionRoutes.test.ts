import express from 'express';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { PrismaClient } from '@prisma/client';
import { artworkAuthorization } from '../../src/Artwork/authorization';
import { artworkRouter } from '../../src/Routes/artwork';
import { catalogArtworkRouter } from '../../src/Routes/catalogArtwork';
import { fixtureDb } from './resolverFixtures';

jest.mock('../../src/Firebase/firebase', () => ({ admin: {} }));

let server: Server;
let base: string;
const fixture = fixtureDb([]);
const findUser = jest.fn(async () => ({ id: 2, private: true, avatar_id: 'AV-01' }));
const findFriend = jest.fn(async () => null as { id: number } | null);
const db = {
  ...fixture.db,
  users: { findUnique: findUser },
  friends: { findFirst: findFriend },
  admin_access_grants: { findUnique: jest.fn(async () => null) },
  beers: {
    findFirst: jest.fn(async ({ where }: { where: { id: number } }) =>
      where.id === 1 ? { id: 1, style_id: 2, cat_id: 3 } : null,
    ),
  },
  avatar_catalog: { findUnique: jest.fn(async () => ({ id: 'AV-01' })) },
} as unknown as PrismaClient;

beforeAll(async () => {
  const app = express();
  app.use((req, res, next) => {
    if (req.headers['x-viewer']) res.locals.user = { id: req.headers['x-viewer'] };
    next();
  });
  app.use(
    '/api/v1',
    catalogArtworkRouter(() => db),
  );
  const auth = artworkAuthorization(
    () => db,
    async uid => ({ uid }),
    () => 'owner',
  );
  app.use(
    '/admin/artwork',
    artworkRouter(() => db, undefined, auth),
  );
  await new Promise<void>(resolve => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close(e => (e ? reject(e) : resolve())));
});

test('catalog and authorized admin preview share the same published resolution', async () => {
  const catalog = await fetch(base + '/api/v1/artwork/beer/1?theme=night');
  expect(catalog.status).toBe(200);
  const body = await catalog.json();
  expect(body.artwork).toMatchObject({
    theme: 'night',
    scene: { source: 'bundled_fallback' },
    foreground: { source: 'bundled_fallback' },
  });
  const url = base + '/admin/artwork/resolution?targetType=beer&targetId=1&role=scene&theme=night';
  expect((await fetch(url)).status).toBe(401);
  expect((await fetch(url, { headers: { Authorization: 'Bearer outsider' } })).status).toBe(403);
  const preview = await fetch(url, { headers: { Authorization: 'Bearer owner' } });
  expect(preview.status).toBe(200);
  expect(preview.headers.get('cache-control')).toBe('no-store');
  expect(await preview.json()).toEqual(body);
});

test('rejects invalid targets and themes without accepting user IDs or draft selectors', async () => {
  for (const path of [
    '/api/v1/artwork/user/1',
    '/api/v1/artwork/beer/01',
    '/api/v1/artwork/beer/1?theme=other',
    '/api/v1/artwork/beer/1?draft=true',
    '/api/v1/artwork/global/__proto__',
  ]) {
    expect((await fetch(base + path)).status).toBe(400);
  }
  expect((await fetch(base + '/api/v1/artwork/beer/9')).status).toBe(404);
});

test('protects private avatar selections and resolves withdrawn selections to default', async () => {
  const url = base + '/api/v1/artwork/users/2/avatar?theme=night';
  expect((await fetch(url)).status).toBe(401);
  expect((await fetch(url, { headers: { 'x-viewer': '1' } })).status).toBe(403);
  const own = await fetch(url, { headers: { 'x-viewer': '2' } });
  expect(own.status).toBe(200);
  const body = await own.json();
  expect(body.artwork).toMatchObject({ avatar: { source: 'bundled_fallback' } });
  expect(JSON.stringify(body)).not.toContain('AV-01');
  findFriend.mockResolvedValueOnce({ id: 1 });
  expect((await fetch(url, { headers: { 'x-viewer': '1' } })).status).toBe(200);
});
