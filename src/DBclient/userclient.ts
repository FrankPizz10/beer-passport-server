import { Context } from '../../context';
import { Prisma } from '@prisma/client';
import { prismaCtx } from '..';
import { getCollectionSize } from './gettableinfo';
import { calcCollectionProgressionForUserBeer, recordEarnedBadges } from './userBadgeClient';
import { getFriendPair } from './privacy';

export const getAllUsers = async () => {
  const users = await prismaCtx.prisma.users.findMany();
  return users;
};

export const getAllUserBasicInfo = async () => {
  const users = await prismaCtx.prisma.users.findMany({
    select: {
      user_name: true,
      id: true,
      private: true,
    },
  });
  return users;
};

export const getUserByUid = async (id: string) => {
  try {
    const user = await prismaCtx.prisma.users.findUnique({
      where: {
        uid: id,
      },
    });
    return user;
  } catch (e) {
    throw new Error('Error fetching user');
  }
};

export const getUserById = async (id: number) => {
  try {
    const user = await prismaCtx.prisma.users.findUnique({
      where: {
        id: id,
      },
    });
    return user;
  } catch (e) {
    throw new Error('Error fetching user');
  }
};

export const updateUserEmail = async (uid: string, email: string) => {
  const user = prismaCtx.prisma.users.update({
    where: {
      uid: uid,
    },
    data: {
      email: email,
    },
  });
  return user;
};

export class ArchivedBeerError extends Error {
  constructor() {
    super('Beer is archived');
    this.name = 'ArchivedBeerError';
  }
}

export const updateOrCreateUserBeer = async (
  user_id: number,
  beer_id: number,
  liked: boolean,
  ctx: Context,
) => {
  const { userBeer, completedBadges } = await ctx.prisma.$transaction(
    async (tx: Prisma.TransactionClient) => {
      // Serialize with catalog archive's FOR UPDATE lock. If an archive commits
      // first, no new history can be created for that beer; existing history can
      // still be updated and removed by its owner.
      const rows = await tx.$queryRaw<Array<{ archived_at: Date | null }>>`
        SELECT archived_at FROM beers WHERE id = ${beer_id} FOR SHARE
      `;
      if (!rows.length) {
        throw new Error('Beer not found');
      }
      const existing = await tx.user_beers.findUnique({
        where: { user_id_beer_id: { user_id, beer_id } },
      });
      if (rows[0].archived_at && !existing) {
        throw new ArchivedBeerError();
      }
      const userBeer = await tx.user_beers.upsert({
        where: { user_id_beer_id: { user_id, beer_id } },
        update: { liked, updated_at: new Date() },
        create: { user_id, beer_id, liked },
      });
      // Completion detection and earned-badge recording run inside the
      // transaction, on the transaction client, so a beer log that
      // completes a collection commits together with its badge award or
      // not at all. Recording is idempotent (keyed by user + collection),
      // so repeated or concurrent logging converges on one row. A badge
      // write failure now fails the whole log request atomically instead
      // of silently losing the award; badge reads still record newly
      // detected completions (additive write-through) as a backstop.
      const completedBadges = (
        await calcCollectionProgressionForUserBeer(user_id, beer_id, tx)
      ).filter(badge => badge.earned);
      if (completedBadges.length > 0) {
        await recordEarnedBadges(
          user_id,
          completedBadges.map(badge => badge.collection.id),
          tx,
        );
      }
      return { userBeer, completedBadges };
    },
  );
  const sendNotifications = async () => {
    // The earned badges were already recorded durably inside the
    // transaction above; this block only sends the BADGE_EARNED
    // notifications for the completions the transaction committed.
    completedBadges.forEach(async badge => {
      try {
        const collectionName = (
          await ctx.prisma.collections.findUnique({
            where: {
              id: badge.collection.id,
            },
          })
        )?.name;
        await ctx.prisma.notifications.upsert({
          where: {
            user_id_message: {
              user_id: user_id,
              message: `You earned the ${collectionName} badge!`,
            },
          },
          update: {
            updated_at: new Date(),
            viewed: false,
          },
          create: {
            user_id: user_id,
            type: 'BADGE_EARNED',
            message: `You earned the ${collectionName} badge!`,
          },
        });
      } catch (e) {
        throw new Error('Error creating notification');
      }
    });
  };
  sendNotifications();
  return userBeer;
};

export const getUserBeersByUserId = async (id: number) => {
  const userBeers = await prismaCtx.prisma.user_beers.findMany({
    where: {
      user_id: id,
    },
  });
  return userBeers;
};

export const getUserBeerByUserIdAndBeerId = async (user_id: number, beer_id: number) => {
  const userBeer = await prismaCtx.prisma.user_beers.findUnique({
    where: {
      user_id_beer_id: {
        user_id: user_id,
        beer_id: beer_id,
      },
    },
  });
  return userBeer;
};

export const getTriedBeersByUserId = async (id: number) => {
  const triedBeers = await prismaCtx.prisma.user_beers.findMany({
    where: {
      user_id: id,
    },
    include: {
      beers: true,
    },
  });
  return triedBeers;
};

export const getLikedBeersByUserId = async (id: number) => {
  const likedBeers = await prismaCtx.prisma.user_beers.findMany({
    where: {
      user_id: id,
      liked: true,
    },
    include: {
      beers: true,
    },
  });
  return likedBeers;
};

// Returns the progress of a user's badge for a given collection
export const calcUserBadgeProgress = async (user_id: number, collection_id: number) => {
  const collectionProgress = await getCollectionProgress(user_id, collection_id);
  const collectionSize = await getCollectionSize(collection_id);
  if (collectionSize === 0) {
    throw new Error('Collection size is 0');
  }
  return parseFloat((collectionProgress / collectionSize).toFixed(2));
};

export const updateUserBadge = async (
  user_id: number,
  collection_id: number,
  earned: boolean,
  progress: number,
  ctx: Context,
) => {
  try {
    const existing = await ctx.prisma.user_badges.findUnique({
      where: {
        user_id_collection_id: {
          user_id: user_id,
          collection_id: collection_id,
        },
      },
    });
    // Earned is a durable fact: a badge already recorded as earned is
    // never un-earned (or regressed) by a later recalculation, e.g. after
    // beers are removed from the user's log. earned_at, once set, is
    // never cleared; it is stamped when the badge first becomes earned.
    const effectiveEarned = Boolean(existing?.earned) || earned;
    const effectiveProgress = effectiveEarned
      ? Math.max(progress, existing?.progress ?? 0)
      : progress;
    const earnedAt = effectiveEarned && !existing?.earned_at ? new Date() : undefined;
    await ctx.prisma.user_badges.upsert({
      where: {
        user_id_collection_id: {
          user_id: user_id,
          collection_id: collection_id,
        },
      },
      update: {
        earned: effectiveEarned,
        progress: effectiveProgress,
        updated_at: new Date(),
        ...(earnedAt ? { earned_at: earnedAt } : {}),
      },
      create: {
        user_id: user_id,
        collection_id: collection_id,
        earned: effectiveEarned,
        progress: effectiveProgress,
        ...(effectiveEarned ? { earned_at: new Date() } : {}),
      },
    });
  } catch (e) {
    throw new Error('Error updating user badge');
  }
  if (earned) {
    const collection = await ctx.prisma.collections.findUnique({
      where: {
        id: collection_id,
      },
    });
    try {
      await ctx.prisma.notifications.upsert({
        where: {
          user_id_message: {
            user_id: user_id,
            message: `You earned the ${collection?.name} badge!`,
          },
        },
        update: {
          updated_at: new Date(),
        },
        create: {
          user_id: user_id,
          type: 'BADGE_EARNED',
          message: `You earned the ${collection?.name} badge!`,
        },
      });
    } catch (e) {
      throw new Error('Error creating notification');
    }
  }
};

export const getUserBadgesByUserId = async (user_id: number) => {
  const userBadges = await prismaCtx.prisma.user_badges.findMany({
    where: {
      user_id: user_id,
    },
    include: {
      collections: true,
    },
  });
  return userBadges;
};

const getCollectionProgress = async (user_id: number, collection_id: number) => {
  const collectionBeers = await prismaCtx.prisma.collection_beers.findMany({
    where: {
      collection_id: collection_id,
    },
  });
  const userBeers = await prismaCtx.prisma.user_beers.findMany({
    where: {
      user_id: user_id,
    },
  });
  let progress = 0;
  for (let i = 0; i < collectionBeers.length; i++) {
    const collectionBeer = collectionBeers[i];
    const userBeer = userBeers.find(
      (beer: { beer_id: number }) => beer.beer_id === collectionBeer.beer_id,
    );
    if (userBeer) {
      progress++;
    }
  }
  return progress;
};

export const getFriendsByUserId = async (user_id: number) => {
  const rows = await prismaCtx.prisma.friends.findMany({
    where: {
      // Pair symmetry: a friendship is one row naming two users, and the
      // caller can sit in either column. Current rows are stored in
      // canonical order (user_1 < user_2, friends_user_order_check), and
      // MySQL-era rows could be stored in either order, so matching only
      // user_1 would hide every friendship where the caller is user_2.
      OR: [{ user_1: user_id }, { user_2: user_id }],
    },
    include: {
      // Field-limited projection (QA finding F-3): this used to include the
      // complete users row, leaking every friend's email, Firebase uid, age,
      // and Expo notification_token to anyone who friended them. The mobile
      // client (beer-passport, Models/SQLData.ts) defines its User type as
      // exactly { id, user_name, private }, and FriendScreen reads only id
      // and user_name from this object, so those three fields are the
      // approved set. Do not widen without a client need.
      users_friends_user_1Tousers: {
        select: {
          id: true,
          user_name: true,
          private: true,
        },
      },
      users_friends_user_2Tousers: {
        select: {
          id: true,
          user_name: true,
          private: true,
        },
      },
    },
  });
  // Normalize to the established response shape: the nested
  // users_friends_user_2Tousers object always carries the OTHER party of
  // the pair (the friend), whichever column the caller occupies. The
  // row's own user_1/user_2 scalars are returned unchanged.
  return rows.map(row => {
    const {
      users_friends_user_1Tousers: user1Side,
      users_friends_user_2Tousers: user2Side,
      ...rest
    } = row;
    return {
      ...rest,
      users_friends_user_2Tousers: row.user_1 === user_id ? user2Side : user1Side,
    };
  });
};

export const deleteUser = async (id: string, ctx: Context) => {
  const deletedUser = await ctx.prisma.users.delete({
    where: {
      uid: id,
    },
  });
  return deletedUser;
};

// Serialize on a users row: SELECT ... FOR UPDATE inside a transaction
// holds the row lock until commit, so a concurrent transaction that
// locks the same row waits and then reads the committed state. The
// privacy toggle and the add-friend decision both key on one account's
// privacy flag, so both lock that account's row first; without this, an
// add that read "public" could commit a pair after a toggle to private
// landed, creating an unapproved friendship with a private account.
// Returns false when no such user exists.
const lockUserRow = async (tx: Prisma.TransactionClient, userId: number): Promise<boolean> => {
  const rows = await tx.$queryRaw<Array<{ id: number }>>`
    SELECT id FROM users WHERE id = ${userId} FOR UPDATE
  `;
  return rows.length > 0;
};

export const updateUserPrivacy = async (id: number, isPrivate: boolean) => {
  // Self-service privacy toggle (finding F-4). Returns the F-3 basic
  // projection, the same field set other user responses expose. Toggling
  // touches nothing else: existing friends pairs are approved follows
  // and survive a switch to private, and pending follow requests stay
  // pending across a switch to public (no auto-approval).
  // The update runs in a transaction that locks the caller's own row
  // first (see lockUserRow): an add-friend decision against this account
  // therefore sees either the old or the new flag, never an interleaving.
  return prismaCtx.prisma.$transaction(async tx => {
    await lockUserRow(tx, id);
    return tx.users.update({
      where: {
        id: id,
      },
      data: {
        private: isPrivate,
      },
      select: {
        id: true,
        user_name: true,
        private: true,
      },
    });
  });
};

// Follow requests (private accounts, finding F-4): a row in
// follow_requests is a pending request and nothing more. Approval
// deletes the row and creates the friends pair; decline or requester
// cancel deletes the row. No status column, and no other code path may
// treat a request as consent to view the target's activity.
export const getFollowRequest = async (requester_id: number, target_id: number) => {
  return prismaCtx.prisma.follow_requests.findUnique({
    where: {
      requester_id_target_id: {
        requester_id: requester_id,
        target_id: target_id,
      },
    },
  });
};

export const createFollowRequest = async (requester_id: number, target_id: number) => {
  // Upsert on the (requester, target) unique key: a repeat request while
  // one is pending returns the existing row instead of erroring or
  // creating a duplicate.
  return prismaCtx.prisma.follow_requests.upsert({
    where: {
      requester_id_target_id: {
        requester_id: requester_id,
        target_id: target_id,
      },
    },
    update: {},
    create: {
      requester_id: requester_id,
      target_id: target_id,
    },
  });
};

export const deleteFollowRequest = async (requester_id: number, target_id: number) => {
  // The deleteMany is the atomic consume that makes decline, cancel,
  // and approval mutually exclusive: under ReadCommitted, a DELETE
  // whose target row is locked by a concurrent transaction waits, then
  // re-evaluates its predicate against the committed state, so the
  // loser of an approve/decline race affects 0 rows and reports
  // not-found instead of acting on a request that no longer exists.
  return prismaCtx.prisma.follow_requests.deleteMany({
    where: {
      requester_id: requester_id,
      target_id: target_id,
    },
  });
};

// Approve a pending follow request: consume the request and create the
// pair in ONE transaction, so the two commit or roll back together.
// Returns the pair (the pre-existing one, if the pair was created
// another way while the request was pending), or null when no request
// was pending. Approval is the target's consent, so it deliberately
// does not take the privacy row lock: the deleteMany count is the
// single point of decision against a racing decline or cancel.
export const approveFollowRequest = async (requester_id: number, target_id: number) => {
  return prismaCtx.prisma.$transaction(async tx => {
    const { count } = await tx.follow_requests.deleteMany({
      where: {
        requester_id: requester_id,
        target_id: target_id,
      },
    });
    if (count === 0) {
      return null;
    }
    const existing = await getFriendPair(target_id, requester_id, tx);
    return existing ?? (await createFriendPair(tx, target_id, requester_id));
  });
};

export const getPendingFollowRequests = async (target_id: number) => {
  return prismaCtx.prisma.follow_requests.findMany({
    where: {
      target_id: target_id,
    },
    orderBy: {
      created_at: 'asc',
    },
    include: {
      // Same approved field set as the friend projections (finding F-3).
      requester: {
        select: {
          id: true,
          user_name: true,
          private: true,
        },
      },
    },
  });
};

// Insert a friends pair through the given client, normalizing pair
// ordering (QA finding F-6): the PostgreSQL schema carries the check
// constraint friends_user_order_check (user_1 < user_2), so the smaller
// id must always be stored as user_1. Inserting the raw (caller, target)
// pair violated the constraint whenever the target's id was smaller than
// the caller's, failing with a generic 400. Shared by addFriend, the
// add-friend decision, and follow-request approval so every pair is
// written the same way.
const createFriendPair = async (client: Prisma.TransactionClient, user1: number, user2: number) => {
  const ordered =
    user1 < user2 ? { user_1: user1, user_2: user2 } : { user_1: user2, user_2: user1 };
  return client.friends.create({
    data: ordered,
  });
};

export const addFriend = async (user1: number, user2: number) => {
  return createFriendPair(prismaCtx.prisma, user1, user2);
};

// The add-friend decision (POST /api/friends/:user2) as ONE transaction
// serialized on the TARGET account's users row (see lockUserRow): the
// target's privacy flag and notification token are read, the existing
// pair is checked, and the pair or follow request is written, all under
// the row lock. A privacy toggle against the same account therefore
// commits either entirely before or entirely after this decision, so a
// pair can never be created for an account that has just gone private.
// The outcome tells the route what to respond and whether a NEW request
// was created (only a new request notifies; a repeat is idempotent and
// silent). Notifications and pushes are the route's job, after commit.
export const addFriendOrFollowRequest = async (callerId: number, targetId: number) => {
  return prismaCtx.prisma.$transaction(async tx => {
    const targetExists = await lockUserRow(tx, targetId);
    if (!targetExists) {
      return { outcome: 'target-not-found' as const };
    }
    const target = await tx.users.findUnique({
      where: {
        id: targetId,
      },
      select: {
        id: true,
        private: true,
        notification_token: true,
      },
    });
    if (!target) {
      return { outcome: 'target-not-found' as const };
    }
    if (await getFriendPair(callerId, targetId, tx)) {
      return { outcome: 'already-friends' as const };
    }
    if (target.private) {
      const existing = await tx.follow_requests.findUnique({
        where: {
          requester_id_target_id: {
            requester_id: callerId,
            target_id: targetId,
          },
        },
      });
      if (existing) {
        return {
          outcome: 'requested' as const,
          request: existing,
          created: false,
          notificationToken: target.notification_token,
        };
      }
      const request = await tx.follow_requests.create({
        data: {
          requester_id: callerId,
          target_id: targetId,
        },
      });
      return {
        outcome: 'requested' as const,
        request: request,
        created: true,
        notificationToken: target.notification_token,
      };
    }
    const friend = await createFriendPair(tx, callerId, targetId);
    return {
      outcome: 'added' as const,
      friend: friend,
      notificationToken: target.notification_token,
    };
  });
};
