/**
 * Async error handling for the private-account routes (finding F-4,
 * error-path follow-up to PR #51).
 *
 * Express 4 does not forward rejected promises from async handlers, so
 * a database failure in a bare async handler hangs the request and
 * never reaches monitoring. These tests mount the real friends and
 * users routers the way src/index.ts wires production: the routers,
 * then a recording error middleware standing in for the Sentry error
 * handler (capture and forward), then the final error responder that
 * answers with the safe generic 500. For each covered route the
 * underlying database call is forced to fail, and the test asserts all
 * three halves of the contract: the client gets the safe generic body
 * (never the internal error), the original error reached the error
 * pipeline, and any write the route had already committed still stands.
 */
import express, { NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { createPrivacyFake } from '../privacyFake';

const mockFake = createPrivacyFake();

jest.mock('../../src/index', () => ({
  prismaCtx: {
    // Lazy: routes read prismaCtx.prisma at call time, after mockFake
    // is initialized.
    get prisma() {
      return mockFake.prisma;
    },
  },
}));
jest.mock('../../src/Notifications/sendNotifications', () => ({
  sendNotifications: jest.fn(),
}));

import friendRoutes from '../../src/Routes/friends';
import userRoutes from '../../src/Routes/users';

// Errors captured by the recording stand-in for the Sentry error
// handler, in arrival order.
const RECORDED_ERRORS: Error[] = [];

const STRANGER = 2;
const PUB = 4;
const PRIV = 5;

let server: Server;
let baseUrl: string;

const asUser = (id: number) => ({ 'x-test-user-id': String(id) });

const seedWorld = () => {
  mockFake.reset();
  mockFake.addUser({
    id: STRANGER,
    user_name: 'stranger',
    private: false,
    notification_token: null,
  });
  mockFake.addUser({ id: PUB, user_name: 'pub', private: false, notification_token: null });
  mockFake.addUser({ id: PRIV, user_name: 'priv', private: true, notification_token: null });
};

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  // Stand-in for decodeUserToken: the caller is chosen per request.
  app.use((req, res, next) => {
    const id = parseInt(req.header('x-test-user-id') ?? '');
    const user = mockFake.users.find(u => u.id === id);
    res.locals.user = { id, user_name: user ? user.user_name : 'unknown' };
    next();
  });
  app.use(friendRoutes);
  app.use(userRoutes);
  // Production wiring, mirrored: the Sentry error handler captures and
  // forwards, then the final responder answers with the safe generic
  // body. The recorder below plays the Sentry half.
  app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
    RECORDED_ERRORS.push(err);
    next(err);
  });
  app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      return next(err);
    }
    return res.status(500).json({ Error: 'Something went wrong' });
  });
  await new Promise<void>(resolve => {
    server = app.listen(0, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

beforeEach(() => {
  jest.clearAllMocks();
  RECORDED_ERRORS.length = 0;
  seedWorld();
});

// The shared shape of every case: a safe generic 500 for the client,
// and the original error, unaltered, in the error pipeline.
const expectSafeFailure = async (res: globalThis.Response, boom: Error) => {
  expect(res.status).toBe(500);
  const text = await res.text();
  expect(JSON.parse(text)).toEqual({ Error: 'Something went wrong' });
  expect(text).not.toContain(boom.message);
  expect(RECORDED_ERRORS).toHaveLength(1);
  expect(RECORDED_ERRORS[0]).toBe(boom);
};

describe('database failures in the PR #51 routes reach the error pipeline', () => {
  it('GET /api/friends/requests: the list query failing is a monitored safe 500', async () => {
    const boom = new Error('database is down');
    mockFake.prisma.follow_requests.findMany.mockRejectedValueOnce(boom);
    const res = await fetch(`${baseUrl}/api/friends/requests`, { headers: asUser(PRIV) });
    await expectSafeFailure(res, boom);
  });

  it('decline: the consume failing is a monitored safe 500 and the request survives', async () => {
    mockFake.addRequest(STRANGER, PRIV);
    const boom = new Error('database is down');
    mockFake.prisma.follow_requests.deleteMany.mockRejectedValueOnce(boom);
    const res = await fetch(`${baseUrl}/api/friends/requests/${STRANGER}/decline`, {
      method: 'POST',
      headers: asUser(PRIV),
    });
    await expectSafeFailure(res, boom);
    expect(mockFake.requests).toHaveLength(1);
    expect(mockFake.pairs).toHaveLength(0);
  });

  it('approve: the consume failing is a monitored safe 500, no pair, request survives', async () => {
    mockFake.addRequest(STRANGER, PRIV);
    const boom = new Error('database is down');
    mockFake.prisma.follow_requests.deleteMany.mockRejectedValueOnce(boom);
    const res = await fetch(`${baseUrl}/api/friends/requests/${STRANGER}/approve`, {
      method: 'POST',
      headers: asUser(PRIV),
    });
    await expectSafeFailure(res, boom);
    expect(mockFake.requests).toHaveLength(1);
    expect(mockFake.pairs).toHaveLength(0);
  });

  it('privacy toggle: the update failing is a monitored safe 500 and the flag is unchanged', async () => {
    const boom = new Error('database is down');
    mockFake.prisma.users.update.mockRejectedValueOnce(boom);
    const res = await fetch(`${baseUrl}/api/users/me/privacy`, {
      method: 'PUT',
      headers: { ...asUser(PRIV), 'content-type': 'application/json' },
      body: JSON.stringify({ private: false }),
    });
    await expectSafeFailure(res, boom);
    expect(mockFake.users.find(u => u.id === PRIV)?.private).toBe(true);
  });

  it('add flow: a notification failure after commit is a monitored safe 500 and the request stands', async () => {
    const boom = new Error('notification store is down');
    mockFake.prisma.notifications.upsert.mockRejectedValueOnce(boom);
    const res = await fetch(`${baseUrl}/api/friends/${PRIV}`, {
      method: 'POST',
      headers: asUser(STRANGER),
    });
    await expectSafeFailure(res, boom);
    // The follow request was committed by the add transaction before
    // the notification work ran; the 500 does not roll it back, and a
    // client retry would find it pending and answer 202.
    expect(mockFake.requests).toHaveLength(1);
    expect(mockFake.requests[0].requester_id).toBe(STRANGER);
    expect(mockFake.requests[0].target_id).toBe(PRIV);
  });

  it('add flow (pair path): a notification failure after commit is a safe 500 and the pair stands', async () => {
    const boom = new Error('notification store is down');
    mockFake.prisma.notifications.upsert.mockRejectedValueOnce(boom);
    const res = await fetch(`${baseUrl}/api/friends/${PUB}`, {
      method: 'POST',
      headers: asUser(STRANGER),
    });
    await expectSafeFailure(res, boom);
    expect(
      mockFake.pairs.some(
        p =>
          (p.user_1 === STRANGER && p.user_2 === PUB) ||
          (p.user_1 === PUB && p.user_2 === STRANGER),
      ),
    ).toBe(true);
  });
});
