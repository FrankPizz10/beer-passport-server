import express, { Express, Request, Response } from 'express';
import {
  addFriend,
  createFollowRequest,
  deleteFollowRequest,
  getFollowRequest,
  getFriendsByUserId,
  getPendingFollowRequests,
} from '../DBclient/userclient';
import { getFriendPair, usersAreFriends } from '../DBclient/privacy';
import { prismaCtx } from '..';
import { sendNotifications } from '../Notifications/sendNotifications';

const firendRoutes: Express = express();

// Get all friends for a user
firendRoutes.get('/api/friends/', async (req: Request, res: Response) => {
  const friends = await getFriendsByUserId(parseInt(res.locals.user.id));
  return res.send(friends);
});

// Get the caller's incoming pending follow requests (private accounts,
// finding F-4). Registered before /api/friends/:user2 so "requests" is
// not captured as a user id. Each row carries the requester's basic info
// in the approved F-3 projection.
firendRoutes.get('/api/friends/requests', async (req: Request, res: Response) => {
  const requests = await getPendingFollowRequests(parseInt(res.locals.user.id));
  return res.send(requests);
});

// Approve a pending follow request addressed to the caller: the request
// row is deleted and the friends pair (the approved follow) is created.
firendRoutes.post(
  '/api/friends/requests/:requesterId/approve',
  async (req: Request, res: Response) => {
    if (!req.params.requesterId || isNaN(parseInt(req.params.requesterId))) {
      return res.status(400).json({ Error: 'Invalid requesterId' });
    }
    const callerId = parseInt(res.locals.user.id);
    const requesterId = parseInt(req.params.requesterId);
    const request = await getFollowRequest(requesterId, callerId);
    if (!request) {
      return res.status(404).json({ Error: 'Follow request not found' });
    }
    try {
      // addFriend stores the pair in canonical order. If the pair already
      // exists (created another way while the request was pending), the
      // approval still converges: clear the request and return the pair.
      const existing = await getFriendPair(callerId, requesterId);
      const friend = existing ?? (await addFriend(callerId, requesterId));
      await deleteFollowRequest(requesterId, callerId);
      await prismaCtx.prisma.notifications.upsert({
        where: {
          user_id_message: {
            user_id: requesterId,
            message: `${res.locals.user.user_name} added you as a friend`,
          },
        },
        update: {
          updated_at: new Date(),
        },
        create: {
          user_id: requesterId,
          type: 'NEW_FRIEND',
          message: `${res.locals.user.user_name} added you as a friend`,
        },
      });
      const requester = await prismaCtx.prisma.users.findUnique({
        where: {
          id: requesterId,
        },
      });
      if (requester && requester.notification_token) {
        sendNotifications([requester.notification_token], {
          title: 'New Friend',
          body: `${res.locals.user.user_name} added you as a friend`,
        });
      }
      return res.send(friend);
    } catch (err) {
      console.log(err);
      return res.status(400).json({ Error: 'Cannot approve follow request' });
    }
  },
);

// Decline a pending follow request addressed to the caller: the request
// row is deleted and no pair is created.
firendRoutes.post(
  '/api/friends/requests/:requesterId/decline',
  async (req: Request, res: Response) => {
    if (!req.params.requesterId || isNaN(parseInt(req.params.requesterId))) {
      return res.status(400).json({ Error: 'Invalid requesterId' });
    }
    const deleted = await deleteFollowRequest(
      parseInt(req.params.requesterId),
      parseInt(res.locals.user.id),
    );
    if (deleted.count === 0) {
      return res.status(404).json({ Error: 'Follow request not found' });
    }
    return res.send(deleted);
  },
);

// Check if a user is a friend
firendRoutes.get('/api/friends/:user2', async (req: Request, res: Response) => {
  if (!req.params.user2 || isNaN(parseInt(req.params.user2))) {
    return res.status(400).json({ Error: 'Invalid user2' });
  }
  const friends = await prismaCtx.prisma.users.findMany({
    where: {
      id: parseInt(req.params.user2),
      // Pair symmetry: the caller can occupy either column of the stored
      // pair (canonical order today, either order in MySQL-era rows), so
      // both orientations must count as friendship.
      OR: [
        {
          friends_friends_user_2Tousers: {
            some: {
              user_1: res.locals.user.id,
            },
          },
        },
        {
          friends_friends_user_1Tousers: {
            some: {
              user_2: res.locals.user.id,
            },
          },
        },
      ],
    },
    // Field-limited projection (QA finding F-3): without a select this
    // returned complete user rows (email, uid, notification_token). Same
    // approved field set as getFriendsByUserId.
    select: {
      id: true,
      user_name: true,
      private: true,
    },
  });
  return res.send(friends);
});

// Get all users that are not friend or user
firendRoutes.get('/api/notfriends', async (req: Request, res: Response) => {
  const friends = await prismaCtx.prisma.users.findMany({
    where: {
      id: {
        not: res.locals.user.id,
      },
      NOT: {
        // Pair symmetry: exclude users paired with the caller in either
        // stored orientation, same as the is-friend check above.
        OR: [
          {
            friends_friends_user_2Tousers: {
              some: {
                user_1: res.locals.user.id,
              },
            },
          },
          {
            friends_friends_user_1Tousers: {
              some: {
                user_2: res.locals.user.id,
              },
            },
          },
        ],
      },
    },
    select: {
      id: true,
      user_name: true,
      private: true,
    },
  });
  return res.send(friends);
});

// Add a friend for a user. For a private target (finding F-4) this
// creates a pending follow request instead of the pair; see below.
firendRoutes.post('/api/friends/:user2', async (req: Request, res: Response) => {
  if (!req.params.user2 || isNaN(parseInt(req.params.user2))) {
    return res.status(400).json({ Error: 'Invalid user2' });
  }
  // Compare as numbers on both sides: res.locals.user.id is a number and
  // req.params.user2 is a string, so a strict === between them never fired
  // and the self-add guard was dead code (QA finding F-6).
  if (Number(res.locals.user.id) === parseInt(req.params.user2)) {
    return res.status(400).json({ Error: 'Cannot add yourself as a friend' });
  }
  const callerId = parseInt(res.locals.user.id);
  const targetId = parseInt(req.params.user2);
  const target = await prismaCtx.prisma.users.findUnique({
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
    // Same rejection the route produced before, when the friends insert
    // failed on the missing user.
    return res.status(400).json({ Error: 'Cannot add friend' });
  }
  // An existing pair short-circuits exactly as before: the duplicate
  // insert used to fail the pair unique constraint and land in the catch
  // below with this same 400, before any notification was sent.
  if (await usersAreFriends(callerId, targetId)) {
    return res.status(400).json({ Error: 'Cannot add friend' });
  }
  if (target.private) {
    // Private target: no pair is created. The add becomes a pending
    // follow request that the target can approve or decline through
    // /api/friends/requests. A repeat request while one is pending is
    // idempotent and returns the same row. API change: the response is
    // 202 with the follow_requests row, not 200 with a friends row.
    const request = await createFollowRequest(callerId, targetId);
    await prismaCtx.prisma.notifications.upsert({
      where: {
        user_id_message: {
          user_id: targetId,
          message: `${res.locals.user.user_name} requested to follow you`,
        },
      },
      update: {
        updated_at: new Date(),
      },
      create: {
        user_id: targetId,
        type: 'FOLLOW_REQUEST',
        message: `${res.locals.user.user_name} requested to follow you`,
      },
    });
    if (target.notification_token) {
      sendNotifications([target.notification_token], {
        title: 'Follow Request',
        body: `${res.locals.user.user_name} requested to follow you`,
      });
    }
    return res.status(202).send(request);
  }
  try {
    const friend = await addFriend(callerId, targetId);
    await prismaCtx.prisma.notifications.upsert({
      where: {
        user_id_message: {
          user_id: targetId,
          message: `${res.locals.user.user_name} added you as a friend`,
        },
      },
      update: {
        updated_at: new Date(),
      },
      create: {
        user_id: targetId,
        type: 'NEW_FRIEND',
        message: `${res.locals.user.user_name} added you as a friend`,
      },
    });
    if (target.notification_token) {
      sendNotifications([target.notification_token], {
        title: 'New Friend',
        body: `${res.locals.user.user_name} added you as a friend`,
      });
    }
    return res.send(friend);
  } catch (err) {
    console.log(err);
    return res.status(400).json({ Error: 'Cannot add friend' });
  }
});

// Delete a friend for a user
firendRoutes.delete('/api/friends/:user2', async (req: Request, res: Response) => {
  if (!req.params.user2 || isNaN(parseInt(req.params.user2))) {
    return res.status(400).json({ Error: 'Invalid user2' });
  }
  const friend = await prismaCtx.prisma.friends.deleteMany({
    where: {
      // Pair symmetry: either party can end the friendship, whichever
      // column each occupies in the stored pair.
      OR: [
        {
          user_1: res.locals.user.id,
          user_2: parseInt(req.params.user2),
        },
        {
          user_1: parseInt(req.params.user2),
          user_2: res.locals.user.id,
        },
      ],
    },
  });
  // The same call also cancels the caller's pending outgoing follow
  // request to this user (private accounts), so a requester withdraws a
  // request with the remove-friend call they already know. The response
  // stays the friends deleteMany result, exactly as before.
  await prismaCtx.prisma.follow_requests.deleteMany({
    where: {
      requester_id: res.locals.user.id,
      target_id: parseInt(req.params.user2),
    },
  });
  return res.send(friend);
});

export default firendRoutes;
