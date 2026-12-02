/**
 * In-memory fake of the Prisma surface used by the private-account
 * feature (finding F-4): the privacy guard, the follow-request flow in
 * the friends routes, the privacy toggle, and the per-user beer reads
 * behind the enforced routes. It implements the real semantics the code
 * depends on: the (user_1, user_2) pair unique key, the
 * (requester_id, target_id) request unique key, pair matching in both
 * stored orientations, select projections, and deleteMany counts.
 * No live database.
 */
import { Prisma } from '@prisma/client';

export interface FakeUser {
  id: number;
  user_name: string;
  private: boolean;
  notification_token: string | null;
}

export interface FakePair {
  id: number;
  user_1: number;
  user_2: number;
}

export interface FakeFollowRequest {
  id: number;
  requester_id: number;
  target_id: number;
  created_at: Date;
  updated_at: Date;
}

export interface FakeUserBeer {
  user_id: number;
  beer_id: number;
  liked: boolean;
}

type PairCondition = { user_1: number; user_2: number };

const applySelect = (
  row: Record<string, unknown>,
  select?: Record<string, boolean>,
): Record<string, unknown> => {
  if (!select) {
    return row;
  }
  const picked: Record<string, unknown> = {};
  for (const key of Object.keys(select)) {
    if (select[key]) {
      picked[key] = row[key];
    }
  }
  return picked;
};

export const createPrivacyFake = () => {
  const users: FakeUser[] = [];
  const pairs: FakePair[] = [];
  const requests: FakeFollowRequest[] = [];
  const userBeers: FakeUserBeer[] = [];
  let nextPairId = 1;
  let nextRequestId = 1;

  const pairMatches = (pair: FakePair, cond: PairCondition) =>
    pair.user_1 === cond.user_1 && pair.user_2 === cond.user_2;

  const findPair = (conditions: PairCondition[]) =>
    pairs.find(pair => conditions.some(cond => pairMatches(pair, cond))) ?? null;

  const prisma = {
    users: {
      findUnique: jest.fn(
        async (args: { where: { id: number }; select?: Record<string, boolean> }) => {
          const user = users.find(u => u.id === args.where.id);
          return user ? applySelect({ ...user }, args.select) : null;
        },
      ),
      update: jest.fn(
        async (args: {
          where: { id: number };
          data: { private: boolean };
          select?: Record<string, boolean>;
        }) => {
          const user = users.find(u => u.id === args.where.id);
          if (!user) {
            throw new Error('Record to update not found');
          }
          user.private = args.data.private;
          return applySelect({ ...user }, args.select);
        },
      ),
    },
    friends: {
      findFirst: jest.fn(async (args: { where: { OR: PairCondition[] } }) =>
        findPair(args.where.OR),
      ),
      create: jest.fn(async (args: { data: PairCondition }) => {
        if (pairs.some(pair => pairMatches(pair, args.data))) {
          throw new Prisma.PrismaClientKnownRequestError(
            'Unique constraint failed on the fields: (`user_1`,`user_2`)',
            { code: 'P2002', clientVersion: '4.14.0' },
          );
        }
        const pair: FakePair = { id: nextPairId++, ...args.data };
        pairs.push(pair);
        return pair;
      }),
      deleteMany: jest.fn(async (args: { where: { OR: PairCondition[] } }) => {
        let count = 0;
        for (let i = pairs.length - 1; i >= 0; i--) {
          if (args.where.OR.some(cond => pairMatches(pairs[i], cond))) {
            pairs.splice(i, 1);
            count += 1;
          }
        }
        return { count };
      }),
    },
    follow_requests: {
      findUnique: jest.fn(
        async (args: {
          where: { requester_id_target_id: { requester_id: number; target_id: number } };
        }) => {
          const key = args.where.requester_id_target_id;
          return (
            requests.find(
              r => r.requester_id === key.requester_id && r.target_id === key.target_id,
            ) ?? null
          );
        },
      ),
      create: jest.fn(async (args: { data: { requester_id: number; target_id: number } }) => {
        if (
          requests.some(
            r => r.requester_id === args.data.requester_id && r.target_id === args.data.target_id,
          )
        ) {
          throw new Prisma.PrismaClientKnownRequestError(
            'Unique constraint failed on the fields: (`requester_id`,`target_id`)',
            { code: 'P2002', clientVersion: '4.14.0' },
          );
        }
        const row: FakeFollowRequest = {
          id: nextRequestId++,
          ...args.data,
          created_at: new Date(),
          updated_at: new Date(),
        };
        requests.push(row);
        return row;
      }),
      upsert: jest.fn(
        async (args: {
          where: { requester_id_target_id: { requester_id: number; target_id: number } };
          create: { requester_id: number; target_id: number };
        }) => {
          const existing = requests.find(
            r =>
              r.requester_id === args.create.requester_id && r.target_id === args.create.target_id,
          );
          if (existing) {
            return existing;
          }
          const row: FakeFollowRequest = {
            id: nextRequestId++,
            ...args.create,
            created_at: new Date(),
            updated_at: new Date(),
          };
          requests.push(row);
          return row;
        },
      ),
      deleteMany: jest.fn(async (args: { where: { requester_id: number; target_id: number } }) => {
        let count = 0;
        for (let i = requests.length - 1; i >= 0; i--) {
          if (
            requests[i].requester_id === args.where.requester_id &&
            requests[i].target_id === args.where.target_id
          ) {
            requests.splice(i, 1);
            count += 1;
          }
        }
        return { count };
      }),
      findMany: jest.fn(
        async (args: {
          where: { target_id: number };
          include?: { requester: { select: Record<string, boolean> } };
        }) =>
          requests
            .filter(r => r.target_id === args.where.target_id)
            .map(r => {
              const requester = users.find(u => u.id === r.requester_id);
              return {
                ...r,
                requester: requester
                  ? applySelect({ ...requester }, args.include?.requester.select)
                  : null,
              };
            }),
      ),
    },
    notifications: {
      upsert: jest.fn(
        async (args: {
          where: { user_id_message: { user_id: number; message: string } };
          create: { user_id: number; type: string; message: string };
        }) => {
          void args;
          return {};
        },
      ),
    },
    user_beers: {
      findMany: jest.fn(async (args: { where: { user_id: number; liked?: boolean } }) =>
        userBeers.filter(
          b =>
            b.user_id === args.where.user_id &&
            (args.where.liked === undefined || b.liked === args.where.liked),
        ),
      ),
    },
    // The only raw query in the feature is the users-row lock
    // (SELECT id FROM users WHERE id = ? FOR UPDATE): answer it from
    // the seeded users, one row when the user exists, none otherwise.
    // Locking itself is a no-op in a single-threaded in-memory fake.
    $queryRaw: jest.fn(async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      const id = values[0] as number;
      return users.some(u => u.id === id) ? [{ id }] : [];
    }),
  };

  // $transaction is attached after the literal so its callback can
  // close over the finished object. It runs the callback against the
  // fake itself, like the real client runs it against the transaction
  // client. Rollback is not modeled: the fake has no failure injection
  // inside a transaction, and the transactional semantics are proven
  // against a real database by the env-gated live concurrency suite.
  const transactionalPrisma = {
    ...prisma,
    $transaction: jest.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(prisma)),
  };

  return {
    prisma: transactionalPrisma,
    users,
    pairs,
    requests,
    userBeers,
    addUser: (user: FakeUser) => {
      users.push(user);
    },
    // Seed a pair in the exact stored orientation given, so tests can
    // exercise legacy reversed rows as well as canonical ones.
    addPair: (user1: number, user2: number) => {
      pairs.push({ id: nextPairId++, user_1: user1, user_2: user2 });
    },
    addRequest: (requesterId: number, targetId: number) => {
      requests.push({
        id: nextRequestId++,
        requester_id: requesterId,
        target_id: targetId,
        created_at: new Date(),
        updated_at: new Date(),
      });
    },
    addUserBeer: (row: FakeUserBeer) => {
      userBeers.push(row);
    },
    reset: () => {
      users.length = 0;
      pairs.length = 0;
      requests.length = 0;
      userBeers.length = 0;
      nextPairId = 1;
      nextRequestId = 1;
    },
  };
};

export type PrivacyFake = ReturnType<typeof createPrivacyFake>;
