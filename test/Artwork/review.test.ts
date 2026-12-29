import express from 'express';
import { Server } from 'node:http';
import { PrismaClient } from '@prisma/client';
import { artworkAuthorization, artworkOwner } from '../../src/Artwork/authorization';
import { artworkRouter } from '../../src/Routes/artwork';

jest.mock('../../src/Firebase/firebase', () => ({ admin: {} }));

describe('artwork authorization', () => {
  let server: Server;
  let base: string;
  const db = {
    users: {
      findUnique: jest.fn(async ({ where }: { where: { uid: string } }) =>
        where.uid === 'missing' ? null : { id: 1 },
      ),
    },
    admin_access_grants: {
      findUnique: jest.fn(async ({ where }: { where: { uid: string } }) =>
        where.uid === 'admin' ? { uid: 'admin' } : null,
      ),
    },
  };
  beforeAll(async () => {
    const app = express();
    const authorize = artworkAuthorization(
      () => db as unknown as PrismaClient,
      async token => {
        if (token === 'invalid') throw Object.assign(new Error(), { code: 'auth/invalid' });
        if (token === 'offline') throw new Error();
        return { uid: token };
      },
      () => 'owner',
    );
    app.use(
      '/artwork',
      artworkRouter(() => db as unknown as PrismaClient, undefined, authorize),
    );
    app.use(authorize);
    app.get('/', (_req, res) =>
      res.json({ uid: res.locals.firebaseUid, role: res.locals.adminRole }),
    );
    app.post('/', artworkOwner, (_req, res) => res.json({ uid: res.locals.firebaseUid }));
    await new Promise<void>(resolve => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No listener');
    base = 'http://127.0.0.1:' + address.port;
  });
  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(e => (e ? reject(e) : resolve())));
  });
  test('requires a verified identity and live grant; ignores claim and actor spoofing', async () => {
    const call = (token?: string, method = 'GET') =>
      fetch(base, {
        method,
        headers: {
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
          'Content-Type': 'application/json',
        },
        ...(method === 'POST'
          ? { body: JSON.stringify({ actor_uid: 'owner', adminRole: 'owner' }) }
          : {}),
      });
    expect((await call()).status).toBe(401);
    expect((await call('invalid')).status).toBe(401);
    expect((await call('offline')).status).toBe(503);
    expect((await call('missing')).status).toBe(401);
    expect((await call('outsider')).status).toBe(403);
    expect(await (await call('admin')).json()).toEqual({ uid: 'admin', role: 'admin' });
    expect((await call('admin', 'POST')).status).toBe(403);
    expect(await (await call('owner', 'POST')).json()).toEqual({ uid: 'owner' });
    const spoof = await fetch(base + '/artwork/policies', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer owner', 'Content-Type': 'application/json' },
      body: JSON.stringify({ sha256: 'a'.repeat(64), actor_uid: 'outsider' }),
    });
    expect(spoof.status).toBe(400);
    const denied = await fetch(base + '/artwork/policies', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ sha256: 'a'.repeat(64), adminRole: 'owner' }),
    });
    expect(denied.status).toBe(403);
  });
});
