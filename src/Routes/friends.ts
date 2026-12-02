import express, { Express, NextFunction, Request, Response } from 'express';
import {
  addFriendOrFollowRequest,
  approveFollowRequest,
  deleteFollowRequest,
  getFriendsByUserId,
  getPendingFollowRequests,
} from '../DBclient/userclient';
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
firendRoutes.get(
  '/api/friends/requests',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const requests = await getPendingFollowRequests(parseInt(res.locals.user.id));
      return res.send(requests);
    } catch (err) {
      // Express 4 does not forward rejected promises from async
      // handlers: without this, a database error here would hang the
      // request and never reach the error pipeline (Sentry).
      return next(err);
    }
  },
);

// Approve a pending follow request addressed to the caller: the request
// row is deleted and the friends pair (the approved follow) is created.
firendRoutes.post(
  '/api/friends/requests/:requesterId/approve',
  async (req: Request, res: Response, next: NextFunction) => {
    if (!req.params.requesterId || isNaN(parseInt(req.params.requesterId))) {
      return res.status(400).json({ Error: 'Invalid requesterId' });
    }
    const callerId = parseInt(res.locals.user.id);
    const requesterId = parseInt(req.params.requesterId);
    try {
      // approveFollowRequest consumes the request and creates the pair
      // in one transaction: if a decline or cancel consumed the request
      // first, it returns null and no pair is created; if it wins, the
      // pair and the consumption commit together.
      const friend = await approveFollowRequest(requesterId, callerId);
      if (!friend) {
        return res.status(404).json({ Error: 'Follow request not found' });
      }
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
      // Domain outcomes (no pending request) return above; anything
      // thrown is an infrastructure failure, so forward it to the error
      // pipeline for a monitored safe 500 instead of masking it as a
      // client error. If the failure came from the notification work
      // after approveFollowRequest returned, the pair is already
      // committed; the 500 tells the client the approval itself needs
      // no retry (a repeated approve finds no pending request and
      // answers the existing 404).
      return next(err);
    }
  },
);

// Decline a pending follow request addressed to the caller: the request
// row is deleted and no pair is created.
firendRoutes.post(
  '/api/friends/requests/:requesterId/decline',
  async (req: Request, res: Response, next: NextFunction) => {
    if (!req.params.requesterId || isNaN(parseInt(req.params.requesterId))) {
      return res.status(400).json({ Error: 'Invalid requesterId' });
    }
    try {
      const deleted = await deleteFollowRequest(
        parseInt(req.params.requesterId),
        parseInt(res.locals.user.id),
      );
      if (deleted.count === 0) {
        return res.status(404).json({ Error: 'Follow request not found' });
      }
      return res.send(deleted);
    } catch (err) {
      return next(err);
    }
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
firendRoutes.post(
  '/api/friends/:user2',
  async (req: Request, res: Response, next: NextFunction) => {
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
    // The whole decision runs in one transaction serialized on the
    // target's users row (addFriendOrFollowRequest): the privacy flag is
    // read under the row lock, so a public-to-private toggle cannot slip
    // between the check and the write and leave an unapproved pair behind.
    let decision;
    try {
      decision = await addFriendOrFollowRequest(callerId, targetId);
    } catch (err) {
      // The domain rejections (missing target, existing pair) are
      // outcomes handled below, not exceptions; anything thrown out of
      // the transaction is an infrastructure failure and goes to the
      // error pipeline for a monitored safe 500.
      return next(err);
    }
    if (decision.outcome === 'target-not-found' || decision.outcome === 'already-friends') {
      // Same rejections the route produced before: a missing target failed
      // the friends insert, and a duplicate pair failed its unique
      // constraint, both landing on this 400 before any notification.
      return res.status(400).json({ Error: 'Cannot add friend' });
    }
    if (decision.outcome === 'requested') {
      // Private target: no pair was created; the add became a pending
      // follow request that the target can approve or decline through
      // /api/friends/requests. Only a NEWLY created request notifies: a
      // repeat while one is pending returns the same row with no second
      // notification upsert and no second push. API change: the response
      // is 202 with the follow_requests row, not 200 with a friends row.
      if (decision.created) {
        try {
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
          if (decision.notificationToken) {
            sendNotifications([decision.notificationToken], {
              title: 'Follow Request',
              body: `${res.locals.user.user_name} requested to follow you`,
            });
          }
        } catch (err) {
          // Post-transaction work: the follow request is already
          // committed, so nothing is rolled back. Forwarding gives the
          // client a safe 500 and monitoring the failure; a client retry
          // is safe because the add is idempotent (the repeat finds the
          // pending request and answers 202 without re-notifying).
          return next(err);
        }
      }
      return res.status(202).send(decision.request);
    }
    try {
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
      if (decision.notificationToken) {
        sendNotifications([decision.notificationToken], {
          title: 'New Friend',
          body: `${res.locals.user.user_name} added you as a friend`,
        });
      }
      return res.send(decision.friend);
    } catch (err) {
      // Post-transaction work, same as the request path above: the pair
      // is already committed. Forward for a monitored safe 500; a client
      // retry is safe because the repeat finds the existing pair and
      // answers the existing 400 without re-notifying.
      return next(err);
    }
  },
);

// Delete a friend for a user
firendRoutes.delete(
  '/api/friends/:user2',
  async (req: Request, res: Response, next: NextFunction) => {
    if (!req.params.user2 || isNaN(parseInt(req.params.user2))) {
      return res.status(400).json({ Error: 'Invalid user2' });
    }
    try {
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
    } catch (err) {
      return next(err);
    }
  },
);

export default firendRoutes;
