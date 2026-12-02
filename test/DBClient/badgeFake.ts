/**
 * In-memory fake of the Prisma surface used by the badge code
 * (collections, user_beers, user_badges, beers, notifications). It
 * implements the real semantics the badge logic depends on: the
 * (user_id, collection_id) unique key on user_badges, upsert
 * create/update branching, updateMany matching on earned_at IS NULL,
 * and rollback of user_beers / user_badges writes when a $transaction
 * callback throws. No live database.
 */
import { Prisma } from '@prisma/client';

export interface FakeCollection {
  id: number;
  name: string;
  difficulty: number;
  description: string;
  beerIds: number[];
}

export interface FakeBadgeRow {
  id: number;
  user_id: number;
  collection_id: number;
  earned: boolean;
  progress: number;
  earned_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export const createBadgeFake = () => {
  const collections: FakeCollection[] = [];
  const beers: { id: number; archived_at: Date | null }[] = [];
  const userBeers: { user_id: number; beer_id: number; liked?: boolean }[] = [];
  const badges: FakeBadgeRow[] = [];
  let nextBadgeId = 1;
  const flags = {
    // Simulate the Prisma upsert race: a competing writer inserts the row
    // first and this upsert loses with P2002.
    failNextUpsertWithP2002: false,
    // Simulate a broken write path (write-through must not break reads).
    failWrites: false,
  };

  const collectionShape = (c: FakeCollection) => ({
    id: c.id,
    name: c.name,
    difficulty: c.difficulty,
    description: c.description,
  });

  const findRow = (user_id: number, collection_id: number) =>
    badges.find(r => r.user_id === user_id && r.collection_id === collection_id);

  const prisma = {
    // Tagged-template raw query, as used by the beer-log archive guard:
    // the beer id is the first interpolated value. Unknown beers return
    // no rows, mirroring the real query against a missing beer.
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, beerId: number) => {
      const beer = beers.find(b => b.id === beerId);
      return beer ? [{ archived_at: beer.archived_at }] : [];
    }),
    // Runs the callback against this same fake (so reads inside the
    // "transaction" see uncommitted writes, like the real thing) and
    // restores the pre-transaction snapshot of userBeers, badges, and
    // nextBadgeId when the callback throws.
    $transaction: jest.fn(async (callback: (tx: unknown) => Promise<unknown>): Promise<unknown> => {
      const userBeersSnapshot = userBeers.map(row => ({ ...row }));
      const badgesSnapshot = badges.map(row => ({ ...row }));
      const nextBadgeIdSnapshot = nextBadgeId;
      try {
        return await callback(prisma);
      } catch (e) {
        userBeers.splice(0, userBeers.length, ...userBeersSnapshot);
        badges.splice(0, badges.length, ...badgesSnapshot);
        nextBadgeId = nextBadgeIdSnapshot;
        throw e;
      }
    }),
    collections: {
      findMany: jest.fn(async () =>
        collections.map(c => ({
          ...collectionShape(c),
          created_at: null,
          updated_at: null,
          collection_beers: c.beerIds.map(beer_id => ({ beer_id })),
        })),
      ),
      findUnique: jest.fn(async (args: { where: { id: number } }) => {
        const c = collections.find(col => col.id === args.where.id);
        return c ? { ...collectionShape(c), created_at: null, updated_at: null } : null;
      }),
    },
    notifications: {
      upsert: jest.fn(async () => ({})),
    },
    user_beers: {
      findMany: jest.fn(async (args: { where: { user_id: number } }) =>
        userBeers.filter(b => b.user_id === args.where.user_id).map(b => ({ beer_id: b.beer_id })),
      ),
      findUnique: jest.fn(
        async (args: { where: { user_id_beer_id: { user_id: number; beer_id: number } } }) => {
          const { user_id: userId, beer_id: beerId } = args.where.user_id_beer_id;
          return userBeers.find(b => b.user_id === userId && b.beer_id === beerId)
            ? { user_id: userId, beer_id: beerId }
            : null;
        },
      ),
      upsert: jest.fn(
        async (args: {
          where: { user_id_beer_id: { user_id: number; beer_id: number } };
          create: { user_id: number; beer_id: number; liked: boolean };
          update: { liked: boolean; updated_at?: Date };
        }) => {
          const { user_id: userId, beer_id: beerId } = args.where.user_id_beer_id;
          const existing = userBeers.find(b => b.user_id === userId && b.beer_id === beerId);
          if (existing) {
            existing.liked = args.update.liked;
            return existing;
          }
          const row = {
            user_id: args.create.user_id,
            beer_id: args.create.beer_id,
            liked: args.create.liked,
          };
          userBeers.push(row);
          return row;
        },
      ),
      delete: jest.fn(
        async (args: { where: { user_id_beer_id: { user_id: number; beer_id: number } } }) => {
          const { user_id: userId, beer_id: beerId } = args.where.user_id_beer_id;
          const index = userBeers.findIndex(b => b.user_id === userId && b.beer_id === beerId);
          if (index < 0) {
            throw new Error('Record to delete does not exist');
          }
          const [row] = userBeers.splice(index, 1);
          return row;
        },
      ),
    },
    user_badges: {
      findMany: jest.fn(async (args: { where: { user_id: number } }) =>
        badges
          .filter(r => r.user_id === args.where.user_id)
          .map(r => {
            const c = collections.find(col => col.id === r.collection_id);
            return { ...r, collections: c ? collectionShape(c) : null };
          }),
      ),
      findUnique: jest.fn(
        async (args: {
          where: { user_id_collection_id: { user_id: number; collection_id: number } };
        }) => {
          const { user_id: userId, collection_id: collectionId } = args.where.user_id_collection_id;
          return findRow(userId, collectionId) ?? null;
        },
      ),
      upsert: jest.fn(
        async (args: {
          where: { user_id_collection_id: { user_id: number; collection_id: number } };
          create: Partial<FakeBadgeRow>;
          update: Partial<FakeBadgeRow>;
        }) => {
          if (flags.failWrites) {
            throw new Error('write failed');
          }
          const { user_id: userId, collection_id: collectionId } = args.where.user_id_collection_id;
          const existing = findRow(userId, collectionId);
          if (flags.failNextUpsertWithP2002) {
            flags.failNextUpsertWithP2002 = false;
            if (!existing) {
              const row = { ...(args.create as FakeBadgeRow) };
              row.id = nextBadgeId++;
              if (!row.created_at) row.created_at = new Date();
              if (!row.updated_at) row.updated_at = new Date();
              if (row.earned_at === undefined) row.earned_at = null;
              badges.push(row);
            }
            throw new Prisma.PrismaClientKnownRequestError(
              'Unique constraint failed on the fields: (`user_id`,`collection_id`)',
              { code: 'P2002', clientVersion: '4.14.0' },
            );
          }
          if (existing) {
            Object.assign(existing, args.update);
            return existing;
          }
          const row = { ...(args.create as FakeBadgeRow) };
          row.id = nextBadgeId++;
          if (!row.created_at) row.created_at = new Date();
          if (!row.updated_at) row.updated_at = new Date();
          if (row.earned_at === undefined) row.earned_at = null;
          badges.push(row);
          return row;
        },
      ),
      update: jest.fn(
        async (args: {
          where: { user_id_collection_id: { user_id: number; collection_id: number } };
          data: Partial<FakeBadgeRow>;
        }) => {
          if (flags.failWrites) {
            throw new Error('write failed');
          }
          const { user_id: userId, collection_id: collectionId } = args.where.user_id_collection_id;
          const row = findRow(userId, collectionId);
          if (!row) {
            throw new Error('Record to update not found');
          }
          Object.assign(row, args.data);
          return row;
        },
      ),
      updateMany: jest.fn(
        async (args: {
          where: { user_id: number; collection_id: number; earned_at?: Date | null };
          data: Partial<FakeBadgeRow>;
        }) => {
          if (flags.failWrites) {
            throw new Error('write failed');
          }
          let count = 0;
          for (const row of badges) {
            if (
              row.user_id === args.where.user_id &&
              row.collection_id === args.where.collection_id &&
              (args.where.earned_at === undefined || row.earned_at === args.where.earned_at)
            ) {
              Object.assign(row, args.data);
              count += 1;
            }
          }
          return { count };
        },
      ),
    },
  };

  return {
    prisma,
    collections,
    beers,
    userBeers,
    badges,
    flags,
    addCollection: (c: FakeCollection) => {
      collections.push(c);
    },
    addBeer: (id: number, archived_at: Date | null = null) => {
      beers.push({ id, archived_at });
    },
    logBeer: (user_id: number, beer_id: number) => {
      if (!userBeers.some(b => b.user_id === user_id && b.beer_id === beer_id)) {
        userBeers.push({ user_id, beer_id });
      }
    },
    removeBeer: (user_id: number, beer_id: number) => {
      const i = userBeers.findIndex(b => b.user_id === user_id && b.beer_id === beer_id);
      if (i >= 0) userBeers.splice(i, 1);
    },
    seedBadge: (row: Omit<FakeBadgeRow, 'id'>) => {
      badges.push({ id: nextBadgeId++, ...row });
    },
    rowsFor: (user_id: number, collection_id: number) =>
      badges.filter(r => r.user_id === user_id && r.collection_id === collection_id),
    reset: () => {
      collections.length = 0;
      beers.length = 0;
      userBeers.length = 0;
      badges.length = 0;
      nextBadgeId = 1;
      flags.failNextUpsertWithP2002 = false;
      flags.failWrites = false;
    },
  };
};

export type BadgeFake = ReturnType<typeof createBadgeFake>;
