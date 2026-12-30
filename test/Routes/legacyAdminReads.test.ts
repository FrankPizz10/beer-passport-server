import express from 'express';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { PrismaClient } from '@prisma/client';
import { artworkAuthorization } from '../../src/Artwork/authorization';
import { legacyAdminReads, blockLegacyWrites } from '../../src/Routes/legacyAdminReads';

jest.mock('../../src/Firebase/firebase', () => ({
  admin: {
    auth: () => ({
      listUsers: async () => ({
        users: [
          {
            uid: 'target',
            email: 'private@example.test',
            refreshTokensValidAfterTime: 'secret',
            metadata: { creationTime: 'created', lastSignInTime: 'signed' },
          },
        ],
      }),
    }),
  },
}));

describe('legacy admin reads', () => {
  let server: Server;
  let base: string;
  let owner: string | undefined;
  let granted: boolean;
  let failed: boolean;
  const target = {
    id: 7,
    uid: 'target',
    user_name: 'tester',
    private: true,
    email: 'private@example.test',
    age: 42,
    avatar_id: null,
    created_at: 'created',
    updated_at: 'updated',
    notification_token: 'push-secret',
    user_beers: ['activity-secret'],
  };
  const project = (select: Record<string, boolean>) =>
    Object.fromEntries(Object.entries(target).filter(([key]) => select[key]));
  const db = {
    users: {
      findUnique: jest.fn(
        async ({
          where,
          select,
        }: {
          where: { id?: number; uid?: string };
          select: Record<string, boolean>;
        }) => {
          if (failed) throw new Error('offline');
          if (where.uid === 'missing') return null;
          if (where.id || where.uid === 'target') return project(select);
          return { id: 1 };
        },
      ),
      findMany: jest.fn(async ({ select }: { select: Record<string, boolean> }) => [
        project(select),
      ]),
    },
    admin_access_grants: {
      findUnique: jest.fn(async ({ where }: { where: { uid: string } }) => {
        if (failed) throw new Error('offline');
        return where.uid === 'admin' && granted ? { uid: 'admin' } : null;
      }),
    },
  };
  const getDb = () => db as unknown as PrismaClient;
  beforeAll(async () => {
    const app = express();
    app.use(
      '/admin',
      artworkAuthorization(
        getDb,
        async token => ({
          uid: token,
          admin: true,
        }),
        () => owner,
      ),
    );
    app.use('/admin', blockLegacyWrites);
    app.use('/admin', legacyAdminReads(getDb));
    await new Promise<void>(resolve => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  });
  beforeEach(() => {
    owner = 'owner';
    granted = true;
    failed = false;
    jest.clearAllMocks();
  });
  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const call = (path: string, token: string, method = 'GET') =>
    fetch(base + '/admin' + path, { method, headers: { Authorization: 'Bearer ' + token } });

  it('uses current grants on every request and ignores historical claims', async () => {
    expect((await call('/users', 'admin')).status).toBe(200);
    granted = false;
    expect((await call('/users', 'admin')).status).toBe(403);
    expect((await call('/users', 'claim-only')).status).toBe(403);
    expect((await call('/users', 'missing')).status).toBe(401);
    owner = undefined;
    expect((await call('/users', 'admin')).status).toBe(503);
    failed = true;
    owner = 'owner';
    expect((await call('/users', 'admin')).status).toBe(503);
  });

  it('limits operational reads and protects identity and activity', async () => {
    const rows = await (await call('/users', 'admin')).json();
    expect(rows).toEqual([
      { id: 7, user_name: 'tester', private: true, created_at: 'created', updated_at: 'updated' },
    ]);
    expect(await (await call('/users/7', 'admin')).json()).toEqual(rows[0]);
    expect((await call('/userbyuid/target', 'admin')).status).toBe(403);
    expect((await call('/firebaseusers', 'admin')).status).toBe(403);
    const own = await (await call('/users/7', 'owner')).json();
    expect(own.email).toBe(target.email);
    expect(own.uid).toBe('target');
    expect(own).not.toHaveProperty('notification_token');
    expect(own).not.toHaveProperty('user_beers');
    expect((await call('/userbyuid/target', 'owner')).status).toBe(200);
    const firebase = await (await call('/firebaseusers', 'owner')).json();
    expect(firebase).toEqual([
      { uid: 'target', email: target.email, createdAt: 'created', lastSignedInAt: 'signed' },
    ]);
  });

  it('blocks writes even for the owner', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
      expect((await call('/users/7', 'owner', method)).status).toBe(403);
  });
});
