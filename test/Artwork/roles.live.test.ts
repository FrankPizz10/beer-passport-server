import express from 'express';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { artworkAdminDb, verifiedArtworkAdminDb } from '../../src/Artwork/adminDb';
import { artworkAuthorization } from '../../src/Artwork/authorization';
import { ArtworkStorage } from '../../src/Artwork/storage';
import { resolveArtworkBatch } from '../../src/Artwork/resolver';
import { artworkRouter } from '../../src/Routes/artwork';
import adminRoutes from '../../src/Routes/admins';
import { digest, fixture } from './ingestionFixtures';

jest.mock('../../src/Firebase/firebase', () => ({
  admin: { auth: () => ({ verifyIdToken: async (uid: string) => ({ uid, admin: true }) }) },
}));
let mockPublicDb: PrismaClient;
jest.mock('../../src/index', () => ({
  prismaCtx: {
    get prisma() {
      return mockPublicDb;
    },
  },
}));
jest.setTimeout(120000);
const live = process.env.ARTWORK_ROLE_LIVE === '1' ? describe : describe.skip;

live('artwork roles against disposable PostgreSQL', () => {
  let runtime: PrismaClient;
  let setup: PrismaClient;
  let server: Server;
  let base: string;
  let dir: string;
  const originalOwner = process.env.ADMIN_OWNER_UID;
  const objects = new Map<string, { bytes: Buffer; contentType: string }>();
  const store = {
    async put(key: string, bytes: Buffer, contentType: string) {
      objects.set(key, { bytes: Buffer.from(bytes), contentType });
    },
    async head(key: string) {
      const obj = objects.get(key);
      if (!obj) throw new Error('Missing test object');
      return { sha256: digest(obj.bytes), size: obj.bytes.length, contentType: obj.contentType };
    },
    async get(key: string) {
      const obj = objects.get(key);
      if (!obj) throw new Error('Missing test object');
      return obj.bytes;
    },
  } as unknown as ArtworkStorage;

  beforeAll(async () => {
    const urls = [
      new URL(process.env.DATABASE_URL || 'invalid:'),
      new URL(process.env.DATABASE_URL_ARTWORK_ADMIN || 'invalid:'),
      new URL(process.env.DATABASE_URL_ROLE_TEST_SETUP || 'invalid:'),
    ];
    const tag = process.env.ARTWORK_ROLE_TEST_RUN || '';
    if (
      !/^bp-artwork-roles-[a-f0-9]{16}$/.test(tag) ||
      urls.some(
        u =>
          u.protocol !== 'postgresql:' ||
          u.hostname !== '127.0.0.1' ||
          !u.port ||
          ['54329', '54339'].includes(u.port) ||
          u.pathname !== '/beerpassport' ||
          u.search ||
          u.hash,
      ) ||
      new Set(urls.map(u => u.port)).size !== 1 ||
      urls.map(u => u.username).join(',') !==
        'beerpassport_server_runtime,beerpassport_artwork_admin,postgres'
    )
      throw new Error('Explicit disposable role-test connections required');
    runtime = new PrismaClient({ adapter: new PrismaPg({ connectionString: urls[0].toString() }) });
    mockPublicDb = runtime;
    setup = new PrismaClient({ adapter: new PrismaPg({ connectionString: urls[2].toString() }) });
    await setup.users.createMany({
      data: ['owner', 'admin', 'outsider'].map(uid => ({
        uid,
        user_name: uid,
        email: uid + '@example.invalid',
        age: 25,
      })),
    });
    await setup.admin_access_grants.create({ data: { uid: 'admin', granted_by_uid: 'owner' } });
    process.env.ADMIN_OWNER_UID = 'owner';
    const app = express();
    app.use(
      '/admin/artwork',
      artworkRouter(
        artworkAdminDb,
        () => store,
        artworkAuthorization(
          verifiedArtworkAdminDb,
          async uid => ({ uid }),
          () => 'owner',
        ),
      ),
    );
    app.use(adminRoutes);
    await new Promise<void>(resolve => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/admin/artwork';
    dir = await mkdtemp(join(tmpdir(), 'artwork-role-test-'));
  });
  afterAll(async () => {
    if (originalOwner === undefined) delete process.env.ADMIN_OWNER_UID;
    else process.env.ADMIN_OWNER_UID = originalOwner;
    if (server)
      await new Promise<void>((resolve, reject) => server.close(e => (e ? reject(e) : resolve())));
    if (runtime) await runtime.$disconnect();
    if (setup) await setup.$disconnect();
    if (process.env.ARTWORK_ROLE_LIVE === '1' && process.env.DATABASE_URL_ARTWORK_ADMIN)
      await artworkAdminDb().$disconnect();
    if (dir) await rm(dir, { recursive: true });
  });

  const request = (path: string, uid: string, body?: unknown) =>
    fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Authorization': 'Bearer ' + uid, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  async function post(path: string, body: unknown) {
    const response = await request(path, 'owner', body);
    if (!response.ok)
      throw new Error('Owner request failed: ' + path + ' (' + response.status + ')');
    return response.json();
  }

  test('separates catalog reads, current admin grants, and owner lifecycle writes', async () => {
    const admin = await verifiedArtworkAdminDb();
    const identity = (db: PrismaClient) =>
      db.$queryRaw<{ name: string }[]>`SELECT current_user::text AS name`;
    expect(await identity(runtime)).toEqual([{ name: 'beerpassport_server_runtime' }]);
    expect(await identity(admin)).toEqual([{ name: 'beerpassport_artwork_admin' }]);
    const legacy = (uid: string, method = 'GET', path = '/admin/users') =>
      fetch(base.replace('/admin/artwork', '') + path, {
        method,
        headers: { Authorization: 'Bearer ' + uid },
      });
    const granted = await legacy('admin');
    expect(granted.status).toBe(200);
    const users = await granted.json();
    expect(users).toHaveLength(3);
    expect(users[0]).not.toHaveProperty('email');
    expect(users[0]).not.toHaveProperty('uid');
    expect((await legacy('outsider')).status).toBe(403);
    expect((await legacy('admin', 'GET', '/admin/userbyuid/owner')).status).toBe(403);
    const owner = await legacy('owner', 'GET', '/admin/userbyuid/owner');
    expect(owner.status).toBe(200);
    expect(await owner.json()).toHaveProperty('email', 'owner@example.invalid');
    expect((await legacy('admin', 'POST')).status).toBe(403);
    expect((await request('/assets', 'admin')).status).toBe(200);
    expect((await request('/assets', 'outsider')).status).toBe(403);
    expect((await request('/policies', 'admin', { sha256: 'a'.repeat(64) })).status).toBe(403);
    await expect(
      runtime.artwork_assets.create({ data: { role: 'scene', title: 'denied' } }),
    ).rejects.toThrow();
    await expect(
      runtime.admin_access_grants.findUnique({ where: { uid: 'admin' } }),
    ).rejects.toThrow();
    await expect(
      admin.users.update({ where: { uid: 'owner' }, data: { private: true } }),
    ).rejects.toThrow();
    await expect(admin.artwork_lifecycle_events.deleteMany()).rejects.toThrow();

    const f = await fixture('role-test');
    const doc = { artwork: f.approved, slots: Object.fromEntries(f.policy.slots) };
    const bytes = Buffer.from(JSON.stringify([doc]));
    const file = join(dir, 'reviewed.json');
    await writeFile(file, bytes);
    process.env.ARTWORK_REVIEWED_POLICIES_FILE = file;
    process.env.ARTWORK_REVIEWED_POLICIES_SHA256 = digest(bytes);
    const sha256 = createHash('sha256').update(JSON.stringify(doc)).digest('hex');
    const policy = await post('/policies', { sha256 });
    const ingested = await post('/ingest', {
      policyId: policy.id,
      submissions: { day: { entry: f.entry, base64: f.bytes.toString('base64') } },
    });
    await post('/versions/' + ingested.versionId + '/approve', {});
    const assignment = await post('/assignments', {
      assetId: ingested.assetId,
      versionId: ingested.versionId,
      target: { type: 'global', id: 'home.hero' },
    });
    await post('/assignments/' + assignment.id + '/publish', { expectedCurrentId: null });
    const [art] = await resolveArtworkBatch(
      runtime,
      [{ type: 'global', id: 'home.hero', role: 'scene' }],
      'day',
      async () => 'https://example.invalid/derivative',
    );
    expect(art).toMatchObject({ scene: { asset_id: ingested.assetId, source: 'global_slot' } });
    await setup.admin_access_grants.delete({ where: { uid: 'admin' } });
    expect((await request('/assets', 'admin')).status).toBe(403);
    expect((await legacy('admin')).status).toBe(403);
  });
});
