/**
 * Profile-existence contract tests (P0.9 review finding 1).
 *
 * Runs the REAL decodeUserToken middleware in front of the REAL
 * src/Routes/users.ts router over HTTP, mounted exactly as
 * src/index.ts mounts them (middleware at '/api', routers at root).
 * Firebase verification and both database surfaces are mocked; no
 * network, no live DB.
 *
 * The contract the mobile client depends on:
 *   verified token + profile row     -> GET /api/userbyuid/ = 200 + row
 *   verified token + NO profile row  -> GET /api/userbyuid/ = 404
 *      (NOT 401: "profile missing" must be distinguishable from
 *      "token invalid" so the client can route to profile completion)
 *   invalid token                    -> 401 on the same route
 *   verified token + NO row, any OTHER protected route -> 401,
 *      exactly as before this change
 *   the read is bound to the token's own uid: a client-supplied uid
 *      (query string) is ignored and can never return another user.
 */
import express from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { decodeUserToken } from '../../src/Middleware/authUsers';
import userRoutes from '../../src/Routes/users';
import { prismaCtx } from '../../src/index';
import { admin } from '../../src/Firebase/firebase';
import { getUserByUid } from '../../src/DBclient/userclient';

jest.mock('../../src/Firebase/firebase', () => ({
  admin: { auth: jest.fn() },
}));
jest.mock('../../src/DBclient/userclient', () => ({
  getUserByUid: jest.fn(),
  deleteUser: jest.fn(),
  getAllUserBasicInfo: jest.fn(),
  updateUserEmail: jest.fn(),
  updateUserPrivacy: jest.fn(),
}));
jest.mock('../../src/DBclient/apikeysclient', () => ({
  getApiKeys: jest.fn(),
}));
jest.mock('@sentry/node', () => ({
  captureException: jest.fn(),
}));
jest.mock('../../src/index', () => ({
  prismaCtx: {
    prisma: {
      users: { create: jest.fn(), findUnique: jest.fn() },
    },
  },
}));
jest.mock('../../src/Utils', () => ({
  checkValidUserName: jest.fn(() => true),
}));

const mockVerifyIdToken = jest.fn();
const mockGetUserByUid = getUserByUid as unknown as jest.Mock;
const prisma = prismaCtx.prisma as unknown as {
  users: { create: jest.Mock; findUnique: jest.Mock };
};

const rowFor = (uid: string) => ({
  id: 42,
  uid,
  email: `${uid}@example.com`,
  age: 30,
  user_name: `name-${uid}`,
  private: false,
});

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  (admin.auth as unknown as jest.Mock).mockReturnValue({
    verifyIdToken: mockVerifyIdToken,
  });
  const app = express();
  app.use(express.json());
  // Same mounting as src/index.ts: the middleware guards '/api' and
  // the routers carry their full '/api/...' paths.
  app.use('/api', decodeUserToken);
  app.use(userRoutes);
  await new Promise<void>(resolve => {
    server = app.listen(0, () => resolve());
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise(resolve => server.close(resolve));
});

beforeEach(() => {
  jest.clearAllMocks();
  (admin.auth as unknown as jest.Mock).mockReturnValue({
    verifyIdToken: mockVerifyIdToken,
  });
});

const getUserByUidRoute = (token: string, query = '') =>
  fetch(`${baseUrl}/api/userbyuid/${query}`, {
    headers: { Authorization: `Bearer ${token}` },
  });

const verifiedAs = (uid: string) => mockVerifyIdToken.mockResolvedValue({ uid, user_id: uid });

describe('GET /api/userbyuid/ profile-existence contract', () => {
  it('answers 200 with the row for a verified identity that has a profile', async () => {
    verifiedAs('uid-a');
    mockGetUserByUid.mockResolvedValue(rowFor('uid-a'));
    prisma.users.findUnique.mockResolvedValue(rowFor('uid-a'));
    const response = await getUserByUidRoute('token-a');
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.uid).toBe('uid-a');
    expect(prisma.users.findUnique).toHaveBeenCalledWith({
      where: { uid: 'uid-a' },
    });
  });

  it('answers 404 (not 401) for a verified identity with no profile row', async () => {
    verifiedAs('uid-new');
    mockGetUserByUid.mockResolvedValue(null);
    const response = await getUserByUidRoute('token-new');
    expect(response.status).toBe(404);
    const body = await response.json();
    expect(body).toEqual({ Error: 'User not found' });
    // The handler short-circuits on the middleware's null user; it
    // never queries with an undefined uid.
    expect(prisma.users.findUnique).not.toHaveBeenCalled();
  });

  it('answers 401 for an invalid token on the same route', async () => {
    mockVerifyIdToken.mockRejectedValue(
      Object.assign(new Error('auth/argument-error'), {
        code: 'auth/argument-error',
      }),
    );
    const response = await getUserByUidRoute('garbage');
    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body).toEqual({ message: 'Unauthorized' });
    expect(mockGetUserByUid).not.toHaveBeenCalled();
  });

  it('answers 401 for a missing Authorization header', async () => {
    const response = await fetch(`${baseUrl}/api/userbyuid/`);
    expect(response.status).toBe(401);
  });

  it('still answers 401 for a verified rowless identity on other protected routes', async () => {
    verifiedAs('uid-new');
    mockGetUserByUid.mockResolvedValue(null);
    const response = await fetch(`${baseUrl}/api/users`, {
      headers: { Authorization: 'Bearer token-new' },
    });
    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body).toEqual({ message: 'Unauthorized' });
  });

  it("binds the read to the token's own uid: a client-supplied uid is ignored", async () => {
    verifiedAs('uid-a');
    mockGetUserByUid.mockResolvedValue(rowFor('uid-a'));
    prisma.users.findUnique.mockResolvedValue(rowFor('uid-a'));
    const response = await getUserByUidRoute('token-a', '?uid=uid-b');
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.uid).toBe('uid-a');
    expect(prisma.users.findUnique).toHaveBeenCalledWith({
      where: { uid: 'uid-a' },
    });
    expect(prisma.users.findUnique).not.toHaveBeenCalledWith({
      where: { uid: 'uid-b' },
    });
  });

  it('keeps registration reachable for the rowless identity the read now identifies', async () => {
    verifiedAs('uid-new');
    mockGetUserByUid.mockResolvedValue(null);
    prisma.users.create.mockResolvedValue(rowFor('uid-new'));
    const response = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer token-new',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        uid: 'uid-new',
        email: 'uid-new@example.com',
        age: 30,
        user_name: 'name-uid-new',
      }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.uid).toBe('uid-new');
  });
});
