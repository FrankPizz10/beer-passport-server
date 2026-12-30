import express from 'express';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import adminRoutes from '../../src/Routes/admins';

const mockPublicFind = jest.fn();
jest.mock('../../src/index', () => ({
  prismaCtx: {
    prisma: {
      users: {
        findUnique: (...args: unknown[]) => mockPublicFind(...args),
        findMany: (...args: unknown[]) => mockPublicFind(...args),
      },
    },
  },
}));
jest.mock('../../src/Firebase/firebase', () => ({
  admin: { auth: () => ({ verifyIdToken: async () => ({ uid: 'admin', admin: true }) }) },
}));

let server: Server;
let base: string;
const ORIGINAL_URL = process.env.DATABASE_URL_ARTWORK_ADMIN;
const ORIGINAL_OWNER = process.env.ADMIN_OWNER_UID;
beforeAll(async () => {
  const app = express();
  app.use(adminRoutes);
  await new Promise<void>(resolve => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
});
afterAll(async () => {
  if (ORIGINAL_URL === undefined) delete process.env.DATABASE_URL_ARTWORK_ADMIN;
  else process.env.DATABASE_URL_ARTWORK_ADMIN = ORIGINAL_URL;
  if (ORIGINAL_OWNER === undefined) delete process.env.ADMIN_OWNER_UID;
  else process.env.ADMIN_OWNER_UID = ORIGINAL_OWNER;
  await new Promise<void>((resolve, reject) => server.close(e => (e ? reject(e) : resolve())));
});

test('missing or invalid artwork credentials never fall back to the public database', async () => {
  process.env.ADMIN_OWNER_UID = 'owner';
  for (const url of [
    undefined,
    'invalid',
    'postgresql://beerpassport_server_runtime:synthetic@127.0.0.1/beerpassport',
  ]) {
    if (url === undefined) delete process.env.DATABASE_URL_ARTWORK_ADMIN;
    else process.env.DATABASE_URL_ARTWORK_ADMIN = url;
    const response = await fetch(base + '/admin/users', {
      headers: { Authorization: 'Bearer token' },
    });
    expect(response.status).toBe(503);
  }
  expect(mockPublicFind).not.toHaveBeenCalled();
});
