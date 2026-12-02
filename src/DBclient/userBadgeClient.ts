import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import { prismaCtx } from '..';

interface UserBadge {
  id: string;
  user_id: number;
  earned: boolean;
  progress: number;
  updated_at: Date;
  collection: {
    id: number;
    name: string;
    difficulty: number;
    description: string;
  };
}

// The response id has always been this synthetic hash (never the
// user_badges row id); the mobile client treats it as an opaque string.
// Keep the derivation byte-identical so stored and live entries for the
// same (user, collection) share one id.
const badgeResponseId = (userId: number, collectionId: number): string =>
  createHash('sha256').update(`${userId}-${collectionId}`).digest('hex');

const sortBadges = (badges: UserBadge[]): UserBadge[] =>
  //sort by earned and then by progress
  badges.sort((a, b) => {
    if (a.earned && !b.earned) {
      return 1;
    }
    if (!a.earned && b.earned) {
      return -1;
    }
    return b.progress - a.progress;
  });

// Live computation from CURRENT collection membership and the user's
// CURRENT beer log. This detects newly earned badges; it is never the
// sole source of truth for reads anymore (see calculateCollectionProgress).
// Note: an empty collection yields progress NaN (0 / 0), which fails the
// progress > 0 filter, so empty collections are neither shown nor earned.
const computeLiveProgress = async (userId: number): Promise<UserBadge[]> => {
  const [collections, userBeers] = await getCollectionsAndUserBeers(userId);

  const collectionProgress: UserBadge[] = collections
    .map(collection => {
      const collectionBeers = collection.collection_beers;
      const userBeersInCollection = userBeers.filter(userBeer =>
        collectionBeers.some(collectionBeer => collectionBeer.beer_id === userBeer.beer_id),
      );
      const progress = userBeersInCollection.length / collectionBeers.length;
      if (progress > 0) {
        return {
          id: badgeResponseId(userId, collection.id),
          user_id: userId,
          earned: Math.abs(progress - 1) < 0.0001,
          progress,
          updated_at: new Date(),
          collection: {
            id: collection.id,
            name: collection.name,
            difficulty: collection.difficulty,
            description: collection.description,
          },
        };
      }
      return null;
    })
    .filter(Boolean) as UserBadge[];

  return collectionProgress;
};

const getStoredBadges = async (userId: number) => {
  return prismaCtx.prisma.user_badges.findMany({
    where: {
      user_id: userId,
    },
    include: {
      collections: true,
    },
  });
};

const isUniqueViolation = (e: unknown): boolean =>
  e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';

// Record one earned badge durably and idempotently, keyed by the
// (user_id, collection_id) unique constraint. The upsert only ever moves
// a row toward earned: it never clears earned or earned_at, and a repeat
// or concurrent call converges on exactly one row.
const upsertEarnedBadge = async (
  userId: number,
  collectionId: number,
  client: Prisma.TransactionClient,
): Promise<void> => {
  const now = new Date();
  const where = {
    user_id_collection_id: {
      user_id: userId,
      collection_id: collectionId,
    },
  };
  try {
    await client.user_badges.upsert({
      where,
      create: {
        user_id: userId,
        collection_id: collectionId,
        earned: true,
        progress: 1,
        earned_at: now,
      },
      update: {
        earned: true,
        progress: 1,
        updated_at: now,
      },
    });
  } catch (e) {
    // Prisma's upsert is not a single atomic INSERT ON CONFLICT in this
    // version: two concurrent first-time records can race and one loses
    // with P2002. The row now exists, so a plain update converges. This
    // retry only helps on the standalone (non-transaction) path: inside
    // a transaction a P2002 aborts the transaction, so an in-transaction
    // caller relies on the transaction's atomicity (the whole unit of
    // work rolls back and can be retried) rather than on this retry.
    if (!isUniqueViolation(e)) {
      throw e;
    }
    await client.user_badges.update({
      where,
      data: {
        earned: true,
        progress: 1,
        updated_at: now,
      },
    });
  }
  // Rows that predate the earned_at column (or were written earned by an
  // older path) may still have earned_at NULL after the upsert's update
  // branch; fill it once. This never overwrites an existing earned_at.
  await client.user_badges.updateMany({
    where: {
      user_id: userId,
      collection_id: collectionId,
      earned_at: null,
    },
    data: {
      earned_at: now,
    },
  });
};

// Record every newly earned badge for a user. Additive only: this is the
// single write path for earned achievements, used at earn time (beer
// logging) and as a write-through on badge reads. Pass a transaction
// client to record as part of that transaction (the beer-log path does,
// so the award commits or rolls back together with the log entry).
export const recordEarnedBadges = async (
  userId: number,
  collectionIds: number[],
  client: Prisma.TransactionClient = prismaCtx.prisma,
): Promise<void> => {
  for (const collectionId of [...new Set(collectionIds)]) {
    await upsertEarnedBadge(userId, collectionId, client);
  }
};

// Merge live progress with stored achievements. A stored earned badge is
// a fact: it stays visible (earned: true) even if the live calculation no
// longer shows the collection complete, or shows no progress at all,
// because beers were removed from the log or collection membership
// changed. Live results still contribute current progress for collections
// the user is working on, and detecting a live completion records it
// (write-through, additive only) so it survives later changes.
export const calculateCollectionProgress = async (userId: number): Promise<UserBadge[]> => {
  const [live, stored] = await Promise.all([computeLiveProgress(userId), getStoredBadges(userId)]);
  const storedEarned = stored.filter(row => row.earned);

  const newlyEarnedIds = live
    .filter(
      badge => badge.earned && !storedEarned.some(row => row.collection_id === badge.collection.id),
    )
    .map(badge => badge.collection.id);
  if (newlyEarnedIds.length > 0) {
    try {
      await recordEarnedBadges(userId, newlyEarnedIds);
    } catch (e) {
      // Write-through is best-effort: a failed bookkeeping write must not
      // fail the read. The next read retries the recording.
    }
  }

  const merged = new Map<number, UserBadge>();
  for (const badge of live) {
    merged.set(badge.collection.id, badge);
  }
  for (const row of storedEarned) {
    const liveEntry = merged.get(row.collection_id);
    if (liveEntry) {
      merged.set(row.collection_id, { ...liveEntry, earned: true });
    } else if (row.collections) {
      merged.set(row.collection_id, {
        id: badgeResponseId(userId, row.collection_id),
        user_id: userId,
        earned: true,
        progress: row.progress,
        updated_at: row.updated_at,
        collection: {
          id: row.collections.id,
          name: row.collections.name,
          difficulty: row.collections.difficulty,
          description: row.collections.description,
        },
      });
    }
  }

  return sortBadges([...merged.values()]);
};

export const calcCollectionProgressionForUserBeer = async (
  user_id: number,
  beer_id: number,
  client: Prisma.TransactionClient = prismaCtx.prisma,
): Promise<UserBadge[]> => {
  const [collections, userBeer, userBeers] = await Promise.all([
    client.collections.findMany({
      where: { retired_at: null },
      include: {
        collection_beers: true,
      },
    }),
    client.user_beers.findUnique({
      where: {
        user_id_beer_id: {
          beer_id,
          user_id,
        },
      },
    }),
    client.user_beers.findMany({
      where: {
        user_id,
      },
    }),
  ]);
  const collectionsWithUserBeer = collections.filter(collection =>
    collection.collection_beers.some(
      collectionBeer => collectionBeer.beer_id === userBeer?.beer_id,
    ),
  );
  const collectionProgress = collectionsWithUserBeer.map(collection => {
    const collectionBeers = collection.collection_beers;
    const userBeersInCollection = userBeers.filter(userBeer =>
      collectionBeers.some(collectionBeer => collectionBeer.beer_id === userBeer.beer_id),
    );
    const progress = userBeersInCollection.length / collectionBeers.length;
    if (Math.abs(progress - 1) < 0.0001) {
      return {
        id: badgeResponseId(user_id, collection.id),
        user_id,
        earned: true,
        progress,
        updated_at: new Date(),
        collection: {
          id: collection.id,
          name: collection.name,
          difficulty: collection.difficulty,
          description: collection.description,
        },
      };
    }
    return null;
  });
  return collectionProgress.filter(Boolean) as UserBadge[];
};

// Count of earned badges: the union of live completions and stored earned
// rows, so a badge once recorded keeps counting after membership changes.
// Newly detected live completions are recorded (additive write-through),
// keeping the count and the badge list in agreement.
export const getUserBadgeCount = async (userId: number): Promise<number> => {
  const [live, stored] = await Promise.all([
    computeLiveProgress(userId),
    prismaCtx.prisma.user_badges.findMany({
      where: { user_id: userId, earned: true },
      select: { collection_id: true },
    }),
  ]);
  const storedEarnedIds = new Set(stored.map(badge => badge.collection_id));
  const liveEarnedIds = new Set(
    live.filter(badge => badge.earned).map(badge => badge.collection.id),
  );
  const newlyEarnedIds = [...liveEarnedIds].filter(id => !storedEarnedIds.has(id));
  if (newlyEarnedIds.length > 0) {
    try {
      await recordEarnedBadges(userId, newlyEarnedIds);
    } catch (e) {
      // Best-effort write-through; counting remains available if persistence fails.
    }
  }
  return new Set([...storedEarnedIds, ...liveEarnedIds]).size;
};

const getCollectionsAndUserBeers = async (
  userId: number,
): Promise<[typeof collections, typeof userBeers]> => {
  const [collections, userBeers] = await Promise.all([
    prismaCtx.prisma.collections.findMany({
      where: { retired_at: null },
      include: {
        collection_beers: {
          select: {
            beer_id: true,
          },
        },
      },
    }),
    prismaCtx.prisma.user_beers.findMany({
      where: {
        user_id: userId,
      },
      select: {
        beer_id: true,
      },
    }),
  ]);
  return [collections, userBeers];
};
