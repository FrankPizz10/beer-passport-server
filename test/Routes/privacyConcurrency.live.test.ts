/**
 * Privacy concurrency, live against a disposable PostgreSQL database.
 *
 * Opt-in: runs only when PRIVACY_LIVE_DB=1, with DATABASE_URL pointing
 * at a disposable database whose schema was created by the migration
 * chain (prisma migrate deploy). Everything except the caller identity
 * is real: the actual src/Routes/friends.ts router over HTTP, the
 * actual src/DBclient/userclient.ts functions, and a real PrismaClient.
 * Only src/index is mocked, to hand the real client to the code under
 * test without booting the app, and the push-notification sender is
 * mocked.
 *
 * The properties under test are the three review findings on PR #51:
 *   1. The privacy toggle and the add-friend decision serialize on the
 *      target account's users row (SELECT ... FOR UPDATE), so a
 *      public-to-private toggle cannot race an add into creating an
 *      unapproved pair.
 *   2. Approve and decline consume the same follow request atomically
 *      (deleteMany count), so exactly one of them can win.
 *   3. (Covered at the fake level in test/Routes/privacy.test.ts: a
 *      repeat request sends no second notification or push.)
 */
import express from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import friendRoutes from '../../src/Routes/friends';
import { prismaCtx } from '../../src/index';

jest.mock('../../src/index', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { PrismaClient: prismaClientCtor } = require('@prisma/client');
  return { prismaCtx: { prisma: new prismaClientCtor() } };
});
jest.mock('../../src/Notifications/sendNotifications', () => ({
  sendNotifications: jest.fn(),
}));

const LIVE = process.env.PRIVACY_LIVE_DB === '1';
const describeLive = LIVE ? describe : describe.skip;
const RUN_TAG = Date.now().toString(36);

jest.setTimeout(120000);

const prisma = prismaCtx.prisma as unknown as import('@prisma/client').PrismaClient;

let server: Server;
let baseUrl: string;
let userCounter = 0;
const names = new Map<number, string>();

const asUser = (id: number) => ({ 'x-test-user-id': String(id) });

const post = async (path: string, id: number) => {
  const res = await fetch(`${baseUrl}${path}`, { method: 'POST', headers: asUser(id) });
  return { status: res.status, body: await res.json() };
};

const mkUser = async (label: string, isPrivate: boolean) => {
  userCounter += 1;
  const userName = `conc_${label}_${RUN_TAG}_${userCounter}`;
  const user = await prisma.users.create({
    data: {
      uid: `conc-${userName}`,
      email: `${userName}@example.test`,
      user_name: userName,
      age: 30,
      private: isPrivate,
    },
  });
  names.set(user.id, user.user_name);
  return user;
};

// Deleting the users cascades to their pairs, requests, and
// notifications (onDelete: Cascade on every one of those FKs).
const cleanupUsers = async (...ids: number[]) => {
  await prisma.users.deleteMany({ where: { id: { in: ids } } });
  for (const id of ids) {
    names.delete(id);
  }
};

const findPair = async (a: number, b: number) =>
  prisma.friends.findFirst({
    where: {
      OR: [
        { user_1: a, user_2: b },
        { user_1: b, user_2: a },
      ],
    },
  });

const countRequests = async (requesterId: number, targetId: number) =>
  prisma.follow_requests.count({
    where: { requester_id: requesterId, target_id: targetId },
  });

// Open a transaction that locks the target's users row FOR UPDATE and
// sets the privacy flag, then hold it open until release() is called.
// This is the same lock the toggle and the add-friend decision take,
// so an add started while the hold is open must wait for the commit
// and then act on the committed flag.
const startHeldPrivacyTx = (targetId: number, isPrivate: boolean) => {
  let signalLocked!: () => void;
  let release!: () => void;
  const locked = new Promise<void>(resolve => {
    signalLocked = resolve;
  });
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const held = prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${targetId} FOR UPDATE`;
    await tx.users.update({ where: { id: targetId }, data: { private: isPrivate } });
    signalLocked();
    await gate;
  });
  return { locked, held, release };
};

beforeAll(async () => {
  if (!LIVE) return;
  const app = express();
  app.use(express.json());
  // Stand-in for decodeUserToken: the caller is chosen per request.
  app.use((req, res, next) => {
    const id = parseInt(req.header('x-test-user-id') ?? '');
    res.locals.user = { id, user_name: names.get(id) ?? 'unknown' };
    next();
  });
  app.use(friendRoutes);
  await new Promise<void>(resolve => {
    server = app.listen(0, () => resolve());
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (!LIVE) return;
  await prisma.$disconnect();
  await new Promise(resolve => server.close(resolve));
});

describeLive('approve and decline racing on one pending request', () => {
  it('exactly one wins and the final state matches the winner, over several rounds', async () => {
    for (let round = 0; round < 5; round++) {
      const requester = await mkUser('req', false);
      const target = await mkUser('tgt', true);
      try {
        await prisma.follow_requests.create({
          data: { requester_id: requester.id, target_id: target.id },
        });
        const [approveRes, declineRes] = await Promise.all([
          post(`/api/friends/requests/${requester.id}/approve`, target.id),
          post(`/api/friends/requests/${requester.id}/decline`, target.id),
        ]);
        const statuses = [approveRes.status, declineRes.status].sort((a, b) => a - b);
        expect(statuses).toEqual([200, 404]);
        // The request is consumed exactly once, by the winner.
        await expect(countRequests(requester.id, target.id)).resolves.toBe(0);
        const pair = await findPair(requester.id, target.id);
        if (approveRes.status === 200) {
          expect(pair).not.toBeNull();
        } else {
          // Decline won: approval must not have created a friendship.
          expect(pair).toBeNull();
        }
      } finally {
        await cleanupUsers(requester.id, target.id);
      }
    }
  });
});

describeLive('add-friend decision serialized against the privacy toggle', () => {
  it('an add waiting on the row lock resolves as a request once private commits', async () => {
    const requester = await mkUser('req', false);
    const target = await mkUser('tgt', false);
    const hold = startHeldPrivacyTx(target.id, true);
    try {
      await hold.locked;
      const addPromise = post(`/api/friends/${target.id}`, requester.id);
      const settled = await Promise.race([
        addPromise.then(
          () => true,
          () => true,
        ),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 300)),
      ]);
      // The add cannot complete while the toggle transaction holds the
      // target's row lock.
      expect(settled).toBe(false);
      hold.release();
      await hold.held;
      const res = await addPromise;
      // It then acts on the committed state: private, so a request and
      // no pair, never an unapproved friendship.
      expect(res.status).toBe(202);
      await expect(countRequests(requester.id, target.id)).resolves.toBe(1);
      await expect(findPair(requester.id, target.id)).resolves.toBeNull();
    } finally {
      hold.release();
      await hold.held.catch(() => undefined);
      await cleanupUsers(requester.id, target.id);
    }
  });

  it('an add waiting on the row lock resolves as a pair once public commits', async () => {
    const requester = await mkUser('req', false);
    const target = await mkUser('tgt', false);
    const hold = startHeldPrivacyTx(target.id, false);
    try {
      await hold.locked;
      const addPromise = post(`/api/friends/${target.id}`, requester.id);
      const settled = await Promise.race([
        addPromise.then(
          () => true,
          () => true,
        ),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 300)),
      ]);
      expect(settled).toBe(false);
      hold.release();
      await hold.held;
      const res = await addPromise;
      expect(res.status).toBe(200);
      await expect(countRequests(requester.id, target.id)).resolves.toBe(0);
      await expect(findPair(requester.id, target.id)).resolves.not.toBeNull();
    } finally {
      hold.release();
      await hold.held.catch(() => undefined);
      await cleanupUsers(requester.id, target.id);
    }
  });
});
