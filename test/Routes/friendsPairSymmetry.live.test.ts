/**
 * Friend pair symmetry, live against a disposable PostgreSQL database.
 *
 * Opt-in: runs only when FRIENDS_LIVE_DB=1, with DATABASE_URL pointing at
 * a disposable database whose schema was created from prisma/schema.prisma
 * (the runner script lives outside the repo). The legacy-ordering blocks
 * additionally require FRIENDS_LIVE_LEGACY=1: they seed pairs stored as
 * (user_1 > user_2), which the MySQL-era app could write (its add flow
 * inserted the raw caller/target order and MySQL carried no ordering
 * check) but the current PostgreSQL CHECK constraint
 * friends_user_order_check forbids, so they only run against a database
 * provisioned without that manual constraint (prisma db push cannot
 * model it; see prisma/schema.prisma header and the init migration).
 *
 * Everything except the caller identity is real: the actual
 * src/Routes/friends.ts router over HTTP, the actual
 * src/DBclient/userclient.ts functions, and a real PrismaClient. Only
 * src/index is mocked, to hand the real client to the code under test
 * without booting the app (which listens and seeds on import), and the
 * push-notification sender is mocked.
 *
 * The property under test: a friendship is ONE stored row naming two
 * users. Listing, the is-friend check, the not-friends list, and removal
 * must behave identically no matter which side of the row the caller is
 * on, and no matter which order the pair was stored in.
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

const LIVE = process.env.FRIENDS_LIVE_DB === '1';
const describeLive = LIVE ? describe : describe.skip;
const LEGACY_OK = process.env.FRIENDS_LIVE_LEGACY === '1';

jest.setTimeout(120000);

const prisma = prismaCtx.prisma as unknown as import('@prisma/client').PrismaClient;

let server: Server;
let baseUrl: string;
// Seeded users. lo < hi by construction (creation order).
let lo: number;
let hi: number;
let other: number;
const names = new Map<number, string>();

const asUser = (id: number) => ({ 'x-test-user-id': String(id) });

const get = async (path: string, id: number) => {
  const res = await fetch(`${baseUrl}${path}`, { headers: asUser(id) });
  return { status: res.status, body: await res.json() };
};
const post = async (path: string, id: number) => {
  const res = await fetch(`${baseUrl}${path}`, { method: 'POST', headers: asUser(id) });
  return { status: res.status, body: await res.json() };
};
const del = async (path: string, id: number) => {
  const res = await fetch(`${baseUrl}${path}`, { method: 'DELETE', headers: asUser(id) });
  return { status: res.status, body: await res.json() };
};

// The other party's id for each row of a friend-list response, derived
// from the row's own user_1/user_2 scalars so the assertion is about
// visibility, not about which nested key carries the user object.
interface FriendUserRef {
  id: number;
  user_name: string;
  private: boolean;
}

interface FriendListRow {
  user_1: number;
  user_2: number;
  users_friends_user_1Tousers?: FriendUserRef | null;
  users_friends_user_2Tousers?: FriendUserRef | null;
}

const listedFriendIds = (rows: FriendListRow[], me: number): number[] =>
  rows.map(r => (r.user_1 === me ? r.user_2 : r.user_1));

const seedPair = async (u1: number, u2: number) => {
  await prisma.friends.create({ data: { user_1: u1, user_2: u2 } });
};
const clearPairs = async () => {
  await prisma.friends.deleteMany({});
};
const pairRows = async () => prisma.friends.findMany({ orderBy: { id: 'asc' } });

beforeAll(async () => {
  if (!LIVE) return;
  const mk = async (name: string) => {
    const u = await prisma.users.create({
      data: {
        uid: `sym-${name}`,
        email: `sym-${name}@example.test`,
        user_name: `sym_${name}`,
        age: 30,
      },
    });
    names.set(u.id, u.user_name);
    return u.id;
  };
  lo = await mk('lo');
  hi = await mk('hi');
  other = await mk('other');
  expect(lo).toBeLessThan(hi);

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
  await clearPairs();
  await prisma.users.deleteMany({ where: { id: { in: [lo, hi, other] } } });
  await prisma.$disconnect();
  await new Promise(resolve => server.close(resolve));
});

const ORDERINGS: Array<{
  label: string;
  legacy: boolean;
  stored: () => { u1: number; u2: number };
}> = [
  {
    label: 'stored canonical order (user_1 < user_2)',
    legacy: false,
    stored: () => ({ u1: lo, u2: hi }),
  },
  {
    label: 'stored legacy reversed order (user_1 > user_2)',
    legacy: true,
    stored: () => ({ u1: hi, u2: lo }),
  },
];

for (const ordering of ORDERINGS) {
  const describeBlock = ordering.legacy && !LEGACY_OK ? describe.skip : describeLive;
  describeBlock(`pair symmetry: ${ordering.label}`, () => {
    beforeEach(async () => {
      await clearPairs();
      const { u1, u2 } = ordering.stored();
      await seedPair(u1, u2);
    });

    it('listing: each user sees the other in their friend list', async () => {
      const fromLo = await get('/api/friends/', lo);
      expect(fromLo.status).toBe(200);
      expect(listedFriendIds(fromLo.body, lo)).toContain(hi);
      const fromHi = await get('/api/friends/', hi);
      expect(fromHi.status).toBe(200);
      expect(listedFriendIds(fromHi.body, hi)).toContain(lo);
    });

    it('listing: the listed friend carries only the approved fields', async () => {
      for (const [me, friend] of [
        [lo, hi],
        [hi, lo],
      ] as const) {
        const res = await get('/api/friends/', me);
        const row = res.body.find(
          (r: FriendListRow) => (r.user_1 === me ? r.user_2 : r.user_1) === friend,
        );
        expect(row).toBeDefined();
        const nested = row.users_friends_user_2Tousers ?? row.users_friends_user_1Tousers;
        expect(nested).toBeDefined();
        expect(nested.id).toBe(friend);
        expect(Object.keys(nested).sort()).toEqual(['id', 'private', 'user_name']);
      }
    });

    it('check: is-friend is true from both sides', async () => {
      const loChecksHi = await get(`/api/friends/${hi}`, lo);
      expect(loChecksHi.status).toBe(200);
      expect(loChecksHi.body.some((u: { id: number }) => u.id === hi)).toBe(true);
      const hiChecksLo = await get(`/api/friends/${lo}`, hi);
      expect(hiChecksLo.status).toBe(200);
      expect(hiChecksLo.body.some((u: { id: number }) => u.id === lo)).toBe(true);
    });

    it('not-friends: neither side is offered the other as a non-friend', async () => {
      const fromLo = await get('/api/notfriends', lo);
      expect(fromLo.body.some((u: { id: number }) => u.id === hi)).toBe(false);
      expect(fromLo.body.some((u: { id: number }) => u.id === other)).toBe(true);
      const fromHi = await get('/api/notfriends', hi);
      expect(fromHi.body.some((u: { id: number }) => u.id === lo)).toBe(false);
      expect(fromHi.body.some((u: { id: number }) => u.id === other)).toBe(true);
    });

    it('removal initiated by the user_1 side removes the pair for both', async () => {
      const { u1, u2 } = ordering.stored();
      const res = await del(`/api/friends/${u2}`, u1);
      expect(res.status).toBe(200);
      expect(await pairRows()).toEqual([]);
      expect(listedFriendIds((await get('/api/friends/', lo)).body, lo)).not.toContain(hi);
      expect(listedFriendIds((await get('/api/friends/', hi)).body, hi)).not.toContain(lo);
      expect((await get(`/api/friends/${hi}`, lo)).body).toEqual([]);
      expect((await get(`/api/friends/${lo}`, hi)).body).toEqual([]);
    });

    it('removal initiated by the user_2 side removes the pair for both', async () => {
      const { u1, u2 } = ordering.stored();
      const res = await del(`/api/friends/${u1}`, u2);
      expect(res.status).toBe(200);
      expect(await pairRows()).toEqual([]);
      expect(listedFriendIds((await get('/api/friends/', lo)).body, lo)).not.toContain(hi);
      expect(listedFriendIds((await get('/api/friends/', hi)).body, hi)).not.toContain(lo);
      expect((await get(`/api/friends/${hi}`, lo)).body).toEqual([]);
      expect((await get(`/api/friends/${lo}`, hi)).body).toEqual([]);
    });
  });
}

describeLive('add flows and edges', () => {
  beforeEach(async () => {
    await clearPairs();
  });

  it('add by the smaller-id user stores one canonical pair, visible from both sides', async () => {
    const res = await post(`/api/friends/${hi}`, lo);
    expect(res.status).toBe(200);
    const rows = await pairRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].user_1).toBe(lo);
    expect(rows[0].user_2).toBe(hi);
    expect(listedFriendIds((await get('/api/friends/', lo)).body, lo)).toContain(hi);
    expect(listedFriendIds((await get('/api/friends/', hi)).body, hi)).toContain(lo);
    expect(
      (await get(`/api/friends/${lo}`, hi)).body.some((u: { id: number }) => u.id === lo),
    ).toBe(true);
  });

  it('add by the larger-id user stores one canonical pair, visible from both sides', async () => {
    const res = await post(`/api/friends/${lo}`, hi);
    expect(res.status).toBe(200);
    const rows = await pairRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].user_1).toBe(lo);
    expect(rows[0].user_2).toBe(hi);
    expect(listedFriendIds((await get('/api/friends/', lo)).body, lo)).toContain(hi);
    expect(listedFriendIds((await get('/api/friends/', hi)).body, hi)).toContain(lo);
    expect(
      (await get(`/api/friends/${hi}`, lo)).body.some((u: { id: number }) => u.id === hi),
    ).toBe(true);
  });

  it('duplicate adds in both orderings create no second pair and behave identically', async () => {
    expect((await post(`/api/friends/${hi}`, lo)).status).toBe(200);
    const dupSameOrder = await post(`/api/friends/${hi}`, lo);
    const dupReverseOrder = await post(`/api/friends/${lo}`, hi);
    // Existing documented behavior: the repeat add is rejected with 400
    // (the unique pair constraint surfaces through the route's catch).
    // What symmetry requires is that BOTH orderings behave the same and
    // neither creates a row.
    expect(dupSameOrder.status).toBe(400);
    expect(dupReverseOrder.status).toBe(400);
    expect(dupSameOrder.body).toEqual({ Error: 'Cannot add friend' });
    expect(dupReverseOrder.body).toEqual({ Error: 'Cannot add friend' });
    expect(await pairRows()).toHaveLength(1);
  });

  it('adding yourself is rejected with 400 and stores nothing', async () => {
    const res = await post(`/api/friends/${lo}`, lo);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ Error: 'Cannot add yourself as a friend' });
    expect(await pairRows()).toEqual([]);
  });

  it('adding a nonexistent user is rejected with 400 and stores nothing', async () => {
    const res = await post('/api/friends/99999999', lo);
    expect(res.status).toBe(400);
    expect(await pairRows()).toEqual([]);
  });

  it('check and removal for a nonexistent or non-friend user are empty no-ops', async () => {
    expect((await get('/api/friends/99999999', lo)).body).toEqual([]);
    expect((await get(`/api/friends/${other}`, lo)).body).toEqual([]);
    const res = await del('/api/friends/99999999', lo);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ count: 0 });
  });
});
