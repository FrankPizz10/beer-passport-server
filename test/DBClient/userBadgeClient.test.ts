/**
 * Durable earned-badge behavior tests for src/DBclient/userBadgeClient.ts.
 *
 * Before this change the badge endpoints answered purely from a live
 * recalculation over current collection membership and the current beer
 * log, and nothing ever wrote to user_badges: completing a collection and
 * then removing a beer (or the collection changing) silently un-earned
 * the badge. These tests pin the new contract against an in-memory fake
 * of the Prisma surface (test/DBClient/badgeFake.ts):
 *
 *   - an earned badge is recorded once, keyed by (user_id, collection_id)
 *   - it stays visible and counted after log / membership changes
 *   - repeated and concurrent recording converges on exactly one row
 *   - pre-existing rows are preserved untouched
 *   - the legacy response shape (fields, synthetic sha256 id) is kept
 */
import { createHash } from 'crypto';
import { createBadgeFake } from './badgeFake';

const mockFake = createBadgeFake();

jest.mock('../../src/index', () => ({
  prismaCtx: {
    // Lazy: the client under test reads prismaCtx.prisma at call time,
    // after mockFake is initialized.
    get prisma() {
      return mockFake.prisma;
    },
  },
}));

import {
  calculateCollectionProgress,
  getUserBadgeCount,
  recordEarnedBadges,
} from '../../src/DBclient/userBadgeClient';

const USER = 7;
const IPA_TOUR = {
  id: 1,
  name: 'IPA Tour',
  difficulty: 2,
  description: 'Drink the IPAs',
  beerIds: [10, 11],
};
const STOUT_SET = {
  id: 2,
  name: 'Stout Set',
  difficulty: 3,
  description: 'Drink the stouts',
  beerIds: [20],
};
const EMPTY_COLLECTION = {
  id: 3,
  name: 'Empty Shelf',
  difficulty: 1,
  description: 'No beers yet',
  beerIds: [] as number[],
};

beforeEach(() => {
  mockFake.reset();
  jest.clearAllMocks();
  mockFake.addCollection(IPA_TOUR);
  mockFake.addCollection(STOUT_SET);
  mockFake.addCollection(EMPTY_COLLECTION);
});

const completeIpaTour = () => {
  mockFake.logBeer(USER, 10);
  mockFake.logBeer(USER, 11);
};

describe('earned badges are durable', () => {
  it('records the badge on completion and keeps it after beers are removed from the log', async () => {
    completeIpaTour();

    const first = await calculateCollectionProgress(USER);
    const entry = first.find(b => b.collection.id === IPA_TOUR.id);
    expect(entry).toMatchObject({ earned: true, progress: 1 });

    const rows = mockFake.rowsFor(USER, IPA_TOUR.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].earned).toBe(true);
    expect(rows[0].earned_at).toBeInstanceOf(Date);

    // The user un-logs every beer in the collection.
    mockFake.removeBeer(USER, 10);
    mockFake.removeBeer(USER, 11);

    const second = await calculateCollectionProgress(USER);
    const kept = second.find(b => b.collection.id === IPA_TOUR.id);
    expect(kept).toBeDefined();
    expect(kept?.earned).toBe(true);
    expect(kept?.progress).toBe(1);
    await expect(getUserBadgeCount(USER)).resolves.toBe(1);
  });

  it('keeps the badge earned when the collection itself grows after completion', async () => {
    completeIpaTour();
    await calculateCollectionProgress(USER);

    // A new beer is added to the collection: live progress drops to 2/3.
    IPA_TOUR.beerIds.push(12);
    try {
      const result = await calculateCollectionProgress(USER);
      const entry = result.find(b => b.collection.id === IPA_TOUR.id);
      expect(entry?.earned).toBe(true);
      expect(entry?.progress).toBeCloseTo(2 / 3);
      await expect(getUserBadgeCount(USER)).resolves.toBe(1);
    } finally {
      IPA_TOUR.beerIds.pop();
    }
  });

  it('does not record anything for a merely in-progress collection', async () => {
    mockFake.logBeer(USER, 10);

    const result = await calculateCollectionProgress(USER);
    const entry = result.find(b => b.collection.id === IPA_TOUR.id);
    expect(entry).toMatchObject({ earned: false, progress: 0.5 });
    expect(mockFake.badges).toHaveLength(0);
    await expect(getUserBadgeCount(USER)).resolves.toBe(0);
  });
});

describe('recording is idempotent', () => {
  it('converges on exactly one row across repeated and concurrent calls', async () => {
    await recordEarnedBadges(USER, [IPA_TOUR.id]);
    await recordEarnedBadges(USER, [IPA_TOUR.id]);
    await Promise.all([
      recordEarnedBadges(USER, [IPA_TOUR.id]),
      recordEarnedBadges(USER, [IPA_TOUR.id]),
      recordEarnedBadges(USER, [IPA_TOUR.id, IPA_TOUR.id]),
    ]);
    const rows = mockFake.rowsFor(USER, IPA_TOUR.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].earned).toBe(true);
    expect(rows[0].earned_at).toBeInstanceOf(Date);
  });

  it('survives the Prisma upsert race (P2002) and still records exactly one row', async () => {
    mockFake.flags.failNextUpsertWithP2002 = true;
    await expect(recordEarnedBadges(USER, [IPA_TOUR.id])).resolves.not.toThrow();
    const rows = mockFake.rowsFor(USER, IPA_TOUR.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].earned).toBe(true);
    expect(rows[0].earned_at).toBeInstanceOf(Date);
  });

  it('concurrent reads of a fresh completion record exactly one row', async () => {
    completeIpaTour();
    await Promise.all([
      calculateCollectionProgress(USER),
      calculateCollectionProgress(USER),
      getUserBadgeCount(USER),
    ]);
    expect(mockFake.rowsFor(USER, IPA_TOUR.id)).toHaveLength(1);
  });

  it('a failing write path does not break reads (write-through is best-effort)', async () => {
    completeIpaTour();
    mockFake.flags.failWrites = true;
    const result = await calculateCollectionProgress(USER);
    expect(result.find(b => b.collection.id === IPA_TOUR.id)?.earned).toBe(true);
    await expect(getUserBadgeCount(USER)).resolves.toBe(1);
  });
});

describe('empty collections', () => {
  it('never shows, earns, or crashes on a zero-beer collection', async () => {
    completeIpaTour();
    const result = await calculateCollectionProgress(USER);
    expect(result.find(b => b.collection.id === EMPTY_COLLECTION.id)).toBeUndefined();
    expect(mockFake.rowsFor(USER, EMPTY_COLLECTION.id)).toHaveLength(0);
    await expect(getUserBadgeCount(USER)).resolves.toBe(1);
  });
});

describe('pre-existing stored rows are preserved', () => {
  it('returns a historically earned badge untouched, with its original earned_at', async () => {
    const earnedAt = new Date('2024-05-01T12:00:00Z');
    mockFake.seedBadge({
      user_id: USER,
      collection_id: STOUT_SET.id,
      earned: true,
      progress: 1,
      earned_at: earnedAt,
      created_at: earnedAt,
      updated_at: earnedAt,
    });

    const result = await calculateCollectionProgress(USER);
    const entry = result.find(b => b.collection.id === STOUT_SET.id);
    expect(entry).toMatchObject({ earned: true, progress: 1 });

    const rows = mockFake.rowsFor(USER, STOUT_SET.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].earned_at).toEqual(earnedAt);
    expect(rows[0].created_at).toEqual(earnedAt);
    await expect(getUserBadgeCount(USER)).resolves.toBe(1);
  });

  it('upgrades a legacy in-progress row in place when the badge is earned', async () => {
    const created = new Date('2024-01-15T12:00:00Z');
    mockFake.seedBadge({
      user_id: USER,
      collection_id: IPA_TOUR.id,
      earned: false,
      progress: 0.5,
      earned_at: null,
      created_at: created,
      updated_at: created,
    });
    completeIpaTour();

    await calculateCollectionProgress(USER);

    const rows = mockFake.rowsFor(USER, IPA_TOUR.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].earned).toBe(true);
    expect(rows[0].created_at).toEqual(created);
    expect(rows[0].earned_at).toBeInstanceOf(Date);
  });

  it('count is the union of stored earned and live completions, before and after changes', async () => {
    mockFake.seedBadge({
      user_id: USER,
      collection_id: STOUT_SET.id,
      earned: true,
      progress: 1,
      earned_at: new Date('2024-05-01T12:00:00Z'),
      created_at: new Date('2024-05-01T12:00:00Z'),
      updated_at: new Date('2024-05-01T12:00:00Z'),
    });
    completeIpaTour();

    await expect(getUserBadgeCount(USER)).resolves.toBe(2);
    mockFake.removeBeer(USER, 10);
    mockFake.removeBeer(USER, 11);
    await expect(getUserBadgeCount(USER)).resolves.toBe(2);
  });
});

describe('legacy response shape is preserved', () => {
  it('returns entries with exactly the fields the mobile client reads', async () => {
    completeIpaTour();
    mockFake.logBeer(USER, 20);

    const result = await calculateCollectionProgress(USER);
    expect(result).toHaveLength(2);
    for (const entry of result) {
      expect(Object.keys(entry).sort()).toEqual([
        'collection',
        'earned',
        'id',
        'progress',
        'updated_at',
        'user_id',
      ]);
      expect(Object.keys(entry.collection).sort()).toEqual([
        'description',
        'difficulty',
        'id',
        'name',
      ]);
      expect(entry.user_id).toBe(USER);
      expect(entry.updated_at).toBeInstanceOf(Date);
      // The id remains the synthetic sha256 of `${userId}-${collectionId}`.
      expect(entry.id).toBe(
        createHash('sha256').update(`${USER}-${entry.collection.id}`).digest('hex'),
      );
    }
  });
});
