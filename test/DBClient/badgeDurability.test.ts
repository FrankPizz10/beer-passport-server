/**
 * Regression test for the badge-loss window closed by recording earned
 * badges inside the beer-log transaction.
 *
 * Before the fix, updateOrCreateUserBeer recorded earned badges after
 * the beer-log transaction committed, in a fire-and-forget block whose
 * failures were swallowed. If that write failed and the user removed a
 * beer before the next badge read, the read-path write-through no longer
 * saw the completion and the award was lost. These tests run the real
 * updateOrCreateUserBeer and the real badge client against the
 * in-memory Prisma fake (test/DBClient/badgeFake.ts), whose
 * $transaction rolls user_beers / user_badges writes back when the
 * callback throws, like the real database.
 */
import { createBadgeFake } from './badgeFake';

const mockFake = createBadgeFake();

jest.mock('../../src/index', () => ({
  prismaCtx: {
    // Lazy: the clients under test read prismaCtx.prisma at call time,
    // after mockFake is initialized.
    get prisma() {
      return mockFake.prisma;
    },
  },
}));

import { updateOrCreateUserBeer } from '../../src/DBclient/userclient';
import { calculateCollectionProgress, getUserBadgeCount } from '../../src/DBclient/userBadgeClient';
import { Context } from '../../context';

const USER = 7;
const ctx = { prisma: mockFake.prisma } as unknown as Context;

// The BADGE_EARNED notifications still run in a fire-and-forget block
// after each log call; flush the event loop so it settles before
// asserting.
const flush = async () => {
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
};

beforeEach(() => {
  mockFake.reset();
  jest.clearAllMocks();
  mockFake.addCollection({
    id: 1,
    name: 'IPA Tour',
    difficulty: 2,
    description: 'Drink the IPAs',
    beerIds: [10, 11],
  });
  mockFake.addBeer(10);
  mockFake.addBeer(11);
});

describe('badge recording is atomic with the beer log', () => {
  it('rolls the completing log entry back when badge recording fails, and keeps the award after a later removal', async () => {
    // Logging the first of two beers completes nothing.
    await updateOrCreateUserBeer(USER, 10, false, ctx);
    await flush();
    expect(mockFake.userBeers).toEqual([{ user_id: USER, beer_id: 10, liked: false }]);
    expect(mockFake.badges).toHaveLength(0);

    // With the badge write path broken, logging the completing beer
    // rejects as one unit: the beer is NOT logged and no badge row
    // exists. The old code resolved here with the beer logged and the
    // award silently lost.
    mockFake.flags.failWrites = true;
    await expect(updateOrCreateUserBeer(USER, 11, false, ctx)).rejects.toThrow('write failed');
    await flush();
    expect(mockFake.userBeers.some(b => b.beer_id === 11)).toBe(false);
    expect(mockFake.badges).toHaveLength(0);

    // Retrying the same log with a healthy write path commits the log
    // entry and exactly one earned badge row together.
    mockFake.flags.failWrites = false;
    await updateOrCreateUserBeer(USER, 11, false, ctx);
    await flush();
    const rows = mockFake.rowsFor(USER, 1);
    expect(rows).toHaveLength(1);
    expect(rows[0].earned).toBe(true);
    expect(rows[0].earned_at).toBeInstanceOf(Date);

    // Removing a beer before any badge read cannot un-earn the badge:
    // it was recorded durably at log time.
    mockFake.removeBeer(USER, 11);
    const progress = await calculateCollectionProgress(USER);
    const entry = progress.find(b => b.collection.id === 1);
    expect(entry).toMatchObject({ earned: true });
    expect(await getUserBadgeCount(USER)).toBe(1);
  });
});
