/**
 * DBClient tests for the Phase 0 friends fixes in src/DBclient/userclient.ts.
 *
 *   - addFriend ordering normalization (QA F-6): the friends table carries
 *     the check constraint friends_user_order_check (user_1 < user_2), so
 *     the smaller id must be inserted as user_1 regardless of who called.
 *   - getFriendsByUserId projection (QA F-3): the nested friend user object
 *     must be limited to the approved fields { id, user_name, private },
 *     the exact field set of the mobile client's User type
 *     (beer-passport, Models/SQLData.ts). Email, Firebase uid, age, and the
 *     Expo notification_token must never be selected.
 *
 * Prisma is mocked through the src/index prismaCtx, as the existing test
 * setup intended. No live database.
 */
import {
  addFriend,
  ArchivedBeerError,
  getFriendsByUserId,
  updateOrCreateUserBeer,
  updateUserBadge,
} from '../../src/DBclient/userclient';
import {
  calcCollectionProgressionForUserBeer,
  recordEarnedBadges,
} from '../../src/DBclient/userBadgeClient';
import { Context } from '../../context';
import { prismaCtx } from '../../src/index';

jest.mock('../../src/index', () => ({
  prismaCtx: {
    prisma: {
      friends: { create: jest.fn(), findMany: jest.fn() },
      collections: { findUnique: jest.fn() },
      notifications: { upsert: jest.fn() },
      $transaction: jest.fn(),
    },
  },
}));
jest.mock('../../src/DBclient/gettableinfo', () => ({
  getCollectionSize: jest.fn(),
}));
jest.mock('../../src/DBclient/userBadgeClient', () => ({
  calcCollectionProgressionForUserBeer: jest.fn(),
  recordEarnedBadges: jest.fn(),
}));

const prisma = prismaCtx.prisma as unknown as {
  friends: { create: jest.Mock; findMany: jest.Mock };
  collections: { findUnique: jest.Mock };
  notifications: { upsert: jest.Mock };
  $transaction: jest.Mock;
};
const progression = calcCollectionProgressionForUserBeer as jest.Mock;
const recordBadges = recordEarnedBadges as unknown as jest.Mock;
const context = (): Context =>
  ({
    prisma: prisma as unknown as Context['prisma'],
  } as Context);

beforeEach(() => {
  jest.clearAllMocks();
  progression.mockResolvedValue([]);
  recordBadges.mockResolvedValue(undefined);
  prisma.collections.findUnique.mockResolvedValue({ id: 5, name: 'IPA Tour' });
  prisma.notifications.upsert.mockResolvedValue({});
});

describe('addFriend ordering normalization (F-6)', () => {
  it('stores (caller, target) unchanged when the caller id is smaller', async () => {
    prisma.friends.create.mockResolvedValue({ id: 1, user_1: 3, user_2: 9 });
    await addFriend(3, 9);
    expect(prisma.friends.create).toHaveBeenCalledWith({
      data: { user_1: 3, user_2: 9 },
    });
  });

  it('swaps the pair when the caller id is larger, satisfying user_1 < user_2', async () => {
    prisma.friends.create.mockResolvedValue({ id: 2, user_1: 3, user_2: 9 });
    const friend = await addFriend(9, 3);
    expect(prisma.friends.create).toHaveBeenCalledWith({
      data: { user_1: 3, user_2: 9 },
    });
    expect(friend).toEqual({ id: 2, user_1: 3, user_2: 9 });
  });
});

describe('getFriendsByUserId projection (F-3)', () => {
  it('selects only id, user_name, private for the friend user object', async () => {
    prisma.friends.findMany.mockResolvedValue([]);
    await getFriendsByUserId(7);
    expect(prisma.friends.findMany).toHaveBeenCalledTimes(1);
    const args = prisma.friends.findMany.mock.calls[0][0];
    // Pair symmetry: the query must match rows where the user sits in
    // either column (this assertion previously pinned { user_1: 7 },
    // which hid every friendship where the caller was user_2).
    expect(args.where).toEqual({ OR: [{ user_1: 7 }, { user_2: 7 }] });
    const select = args.include.users_friends_user_2Tousers.select;
    expect(Object.keys(select).sort()).toEqual(['id', 'private', 'user_name']);
    expect(select).toEqual({ id: true, user_name: true, private: true });
    // Sensitive fields must never be part of the projection.
    for (const field of ['email', 'uid', 'age', 'notification_token']) {
      expect(select).not.toHaveProperty(field);
    }
  });
});

describe('getFriendsByUserId pair symmetry (response normalization)', () => {
  it('exposes the other party under users_friends_user_2Tousers for both stored orientations', async () => {
    const me = { id: 7, user_name: 'me', private: false };
    const friend = { id: 9, user_name: 'friend', private: true };
    prisma.friends.findMany.mockResolvedValue([
      // Caller is user_1: the friend is the user_2 relation.
      {
        id: 1,
        user_1: 7,
        user_2: 9,
        users_friends_user_1Tousers: me,
        users_friends_user_2Tousers: friend,
      },
      // Caller is user_2 (legacy reversed storage): the friend is the
      // user_1 relation, and must still surface in the same nested key
      // the client reads.
      {
        id: 2,
        user_1: 9,
        user_2: 7,
        users_friends_user_1Tousers: friend,
        users_friends_user_2Tousers: me,
      },
    ]);
    const result = await getFriendsByUserId(7);
    expect(result).toHaveLength(2);
    for (const row of result) {
      expect(row.users_friends_user_2Tousers).toEqual(friend);
      expect(row).not.toHaveProperty('users_friends_user_1Tousers');
    }
    // The rows' own scalars stay truthful about the stored orientation.
    expect(result[0].user_1).toBe(7);
    expect(result[1].user_1).toBe(9);
  });
});

describe('updateOrCreateUserBeer archive concurrency guard', () => {
  const run = async (archived: boolean, existing: boolean) => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ archived_at: archived ? new Date() : null }]),
      user_beers: {
        findUnique: jest.fn().mockResolvedValue(existing ? { user_id: 4, beer_id: 9 } : null),
        upsert: jest.fn().mockResolvedValue({ user_id: 4, beer_id: 9, liked: true }),
      },
    };
    prisma.$transaction.mockImplementation(async (callback: (transaction: typeof tx) => unknown) =>
      callback(tx),
    );
    return {
      tx,
      result: await updateOrCreateUserBeer(4, 9, true, context()),
    };
  };

  it('creates history only while the beer row is active under a share lock', async () => {
    const { tx } = await run(false, false);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(tx.user_beers.upsert).toHaveBeenCalledWith({
      where: { user_id_beer_id: { user_id: 4, beer_id: 9 } },
      update: { liked: true, updated_at: expect.any(Date) },
      create: { user_id: 4, beer_id: 9, liked: true },
    });
  });

  it('does not create new history after an archive wins the row-lock race', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ archived_at: new Date() }]),
      user_beers: { findUnique: jest.fn().mockResolvedValue(null), upsert: jest.fn() },
    };
    prisma.$transaction.mockImplementation(async (callback: (transaction: typeof tx) => unknown) =>
      callback(tx),
    );
    await expect(updateOrCreateUserBeer(4, 9, true, context())).rejects.toBeInstanceOf(
      ArchivedBeerError,
    );
    expect(tx.user_beers.upsert).not.toHaveBeenCalled();
  });

  it('allows an existing history row to be updated after the beer is archived', async () => {
    const { tx } = await run(true, true);
    expect(tx.user_beers.upsert).toHaveBeenCalledTimes(1);
  });
});

describe('updateOrCreateUserBeer records earned badges durably', () => {
  // Completion detection and badge recording run inside the mocked
  // $transaction callback, so they settle with the awaited log call. The
  // BADGE_EARNED notifications still run in the fire-and-forget block
  // afterwards; flush the event loop so it settles before asserting.
  const flush = async () => {
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
  };

  const completedBadge = {
    id: 'x'.repeat(64),
    user_id: 4,
    earned: true,
    progress: 1,
    updated_at: new Date(),
    collection: { id: 5, name: 'IPA Tour', difficulty: 2, description: '' },
  };

  const setupTx = () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ archived_at: null }]),
      user_beers: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({ user_id: 4, beer_id: 9, liked: true }),
      },
    };
    prisma.$transaction.mockImplementation(async (callback: (transaction: typeof tx) => unknown) =>
      callback(tx),
    );
    return tx;
  };

  it('records the completed collection inside the transaction, with the tx client', async () => {
    const tx = setupTx();
    progression.mockResolvedValue([completedBadge]);
    await updateOrCreateUserBeer(4, 9, true, context());
    await flush();
    expect(progression).toHaveBeenCalledWith(4, 9, tx);
    expect(recordBadges).toHaveBeenCalledTimes(1);
    expect(recordBadges).toHaveBeenCalledWith(4, [5], tx);
  });

  it('records nothing when no collection is completed', async () => {
    const tx = setupTx();
    progression.mockResolvedValue([]);
    await updateOrCreateUserBeer(4, 9, true, context());
    await flush();
    expect(progression).toHaveBeenCalledWith(4, 9, tx);
    expect(recordBadges).not.toHaveBeenCalled();
  });

  it('fails the beer log when badge recording fails', async () => {
    setupTx();
    progression.mockResolvedValue([completedBadge]);
    recordBadges.mockRejectedValue(new Error('db down'));
    await expect(updateOrCreateUserBeer(4, 9, true, context())).rejects.toThrow('db down');
  });
});

describe('updateUserBadge never un-earns a stored badge', () => {
  const badgeCtx = (existing: object | null) => {
    const upsert = jest.fn().mockResolvedValue({});
    const ctx = {
      prisma: {
        user_badges: {
          findUnique: jest.fn().mockResolvedValue(existing),
          upsert,
        },
        collections: { findUnique: jest.fn().mockResolvedValue({ id: 5, name: 'IPA Tour' }) },
        notifications: { upsert: jest.fn().mockResolvedValue({}) },
      },
    } as unknown as Context;
    return { ctx, upsert };
  };

  it('keeps earned=true and the original earned_at when a recalculation reports not earned', async () => {
    const earnedAt = new Date('2024-05-01T12:00:00Z');
    const { ctx, upsert } = badgeCtx({
      user_id: 4,
      collection_id: 5,
      earned: true,
      progress: 1,
      earned_at: earnedAt,
    });
    await updateUserBadge(4, 5, false, 0.25, ctx);
    expect(upsert).toHaveBeenCalledTimes(1);
    const args = upsert.mock.calls[0][0];
    expect(args.update.earned).toBe(true);
    expect(args.update.progress).toBe(1);
    expect(args.update).not.toHaveProperty('earned_at');
  });

  it('stamps earned_at when a badge first becomes earned', async () => {
    const { ctx, upsert } = badgeCtx(null);
    await updateUserBadge(4, 5, true, 1, ctx);
    const args = upsert.mock.calls[0][0];
    expect(args.create.earned).toBe(true);
    expect(args.create.earned_at).toBeInstanceOf(Date);
  });
});
