import { Prisma } from '@prisma/client';
import { prismaCtx } from '..';

// Privacy guard for Instagram-style private accounts (finding F-4).
//
// A user's ACTIVITY (tried/liked beers, badges) is visible to exactly:
//   - the user themself,
//   - everyone, while the user's account is public (users.private =
//     false, the schema default, so every legacy user is public), and
//   - approved follows of a private user. In this codebase an approved
//     follow IS a row in the friends table: existing pairs were formed
//     while both accounts were public and stay approved if a user later
//     switches to private (Frank's legacy rule, Dec 1, 2026).
//
// A pending follow request (follow_requests) is NOT an approved follow
// and grants nothing. Basic identity ({ id, user_name, private }) is not
// activity and stays public everywhere; this guard gates activity only.

// The stored friends pair naming two users, or null. Pair symmetry: the
// caller can occupy either column (canonical order user_1 < user_2
// today, either order in MySQL-era rows), so both orientations match.
// The client is a parameter so transactional callers (the add-friend
// decision, follow-request approval) check pair state inside their own
// transaction instead of racing a separate read.
export const getFriendPair = async (
  userA: number,
  userB: number,
  client: Prisma.TransactionClient = prismaCtx.prisma,
) => {
  return client.friends.findFirst({
    where: {
      OR: [
        { user_1: userA, user_2: userB },
        { user_1: userB, user_2: userA },
      ],
    },
  });
};

export const usersAreFriends = async (
  userA: number,
  userB: number,
  client: Prisma.TransactionClient = prismaCtx.prisma,
): Promise<boolean> => {
  return (await getFriendPair(userA, userB, client)) !== null;
};

export const canViewUserActivity = async (viewerId: number, ownerId: number): Promise<boolean> => {
  if (viewerId === ownerId) {
    return true;
  }
  if (!Number.isInteger(ownerId)) {
    // Not a real user id: nothing to protect. Let the caller's existing
    // behavior for malformed ids stand rather than inventing an error.
    return true;
  }
  const owner = await prismaCtx.prisma.users.findUnique({
    where: { id: ownerId },
    select: { private: true },
  });
  if (!owner) {
    // No such user: no activity exists to protect, so keep the existing
    // empty-result behavior of the underlying endpoint.
    return true;
  }
  if (!owner.private) {
    return true;
  }
  return usersAreFriends(viewerId, ownerId);
};
