import express, { Express, NextFunction, Request, Response } from 'express';
import { prismaCtx } from '../index';
import {
  deleteUser,
  getAllUserBasicInfo,
  updateUserEmail,
  updateUserPrivacy,
} from '../DBclient/userclient';
import { checkValidUserName } from '../Utils';
import { Prisma } from '@prisma/client';
import { artworkTheme, selectedAvatar } from '../Artwork/catalog';

const userRoutes: Express = express();

// Get user name by id
userRoutes.get('/api/users/:id', async (req: Request, res: Response) => {
  if (isNaN(parseInt(req.params.id))) {
    res.statusCode = 400;
    return res.json({ Error: 'Invalid id' });
  }
  const user = await prismaCtx.prisma.users.findUnique({
    where: {
      id: parseInt(req.params.id),
    },
    select: {
      user_name: true,
    },
  });
  if (!user) {
    res.statusCode = 404;
    return res.json({ Error: 'User not found' });
  }
  return res.send(user);
});

// Get all user basic info
userRoutes.get('/api/users', async (req: Request, res: Response) => {
  const users = await getAllUserBasicInfo();
  return res.send(users);
});

// Get basic info for user by user name
userRoutes.get('/api/userbyname/:user_name', async (req: Request, res: Response) => {
  const user = await prismaCtx.prisma.users.findUnique({
    where: {
      user_name: req.params.user_name,
    },
    select: {
      id: true,
      user_name: true,
      private: true,
    },
  });
  if (!user) {
    res.statusCode = 404;
    return res.json({ Error: 'User not found' });
  }
  return res.send(user);
});

// Get user by uid
userRoutes.get('/api/userbyuid/', async (req: Request, res: Response) => {
  try {
    // decodeUserToken lets a verified identity with no database row
    // reach ONLY this handler (P0.9 review finding 1): res.locals.user
    // is null in exactly that case, and the unambiguous answer is 404
    // ("no profile for your own uid yet") — never the middleware 401
    // that an invalid token gets, so the client can tell a missing
    // profile apart from bad credentials. The lookup below is always
    // by the caller's own authenticated uid; no client-supplied uid
    // is read, so this route cannot expose another user's profile or
    // existence.
    if (!res.locals.user) {
      res.statusCode = 404;
      return res.json({ Error: 'User not found' });
    }
    const user = await prismaCtx.prisma.users.findUnique({
      where: {
        uid: res.locals.user.uid,
      },
    });
    if (!user) {
      res.statusCode = 404;
      return res.json({ Error: 'User not found' });
    }
    const artwork = await selectedAvatar(
      prismaCtx.prisma,
      user.avatar_id,
      artworkTheme(req.query.theme),
    );
    return res.send({ ...user, ...(artwork ? { artwork } : {}) });
  } catch (err) {
    res.statusCode = 500;
    return res.json({ Error: 'Something went wrong' });
  }
});

// Check if a user or email exists
userRoutes.post('/userexists/', async (req: Request, res: Response) => {
  if (!req.body.user_name || !req.body.email) {
    res.statusCode = 400;
    return res.json({ Error: 'Missing user_name or email' });
  }
  try {
    const userName = await prismaCtx.prisma.users.findUnique({
      where: {
        user_name: req.body.user_name,
      },
    });
    if (userName) {
      res.statusCode = 200;
      return res.json({ exists: true, type: 'user_name' });
    }
    const email = await prismaCtx.prisma.users.findUnique({
      where: {
        email: req.body.email,
      },
    });
    if (email) {
      res.statusCode = 200;
      return res.json({ exists: true, type: 'email' });
    }
    return res.send({ exists: false });
  } catch (err) {
    res.statusCode = 500;
    return res.json({ Error: 'Something went wrong' });
  }
});

// Add user
userRoutes.post('/api/users', async (req: Request, res: Response) => {
  if (!req.body.uid || !req.body.email || !req.body.age || !req.body.user_name) {
    res.statusCode = 400;
    return res.json({ Error: 'Missing uid, email, age, or user_name' });
  }
  // Bind the created profile to the caller's verified Firebase token uid
  // (exposed by decodeUserToken as res.locals.firebaseUid). Without this
  // check anyone with any valid token could register a profile claiming
  // someone else's uid (QA finding F-1, uid squatting).
  if (!res.locals.firebaseUid) {
    res.statusCode = 401;
    return res.json({ Error: 'Unauthorized' });
  }
  if (req.body.uid !== res.locals.firebaseUid) {
    res.statusCode = 403;
    return res.json({ Error: 'uid does not match the authenticated user' });
  }
  if (!checkValidUserName(req.body.user_name)) {
    res.statusCode = 400;
    return res.json({ Error: 'Inavlid username!' });
  }
  try {
    const user = await prismaCtx.prisma.users.create({
      data: {
        uid: res.locals.firebaseUid,
        email: req.body.email,
        age: parseInt(req.body.age),
        user_name: req.body.user_name,
      },
    });
    return res.send(user);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError) {
      res.statusCode = 400;
      return res.json({ Error: 'User already exists' });
    }
    res.statusCode = 500;
    return res.json({ Error: 'Something went wrong' });
  }
});

// Update user email
userRoutes.patch('/api/users/email', async (req: Request, res: Response) => {
  try {
    if (!req.body.email || req.body.email.length < 1) {
      res.statusCode = 400;
      return res.json({ Error: 'Missing email' });
    }
    const user = await updateUserEmail(res.locals.user.uid, req.body.email);
    return res.send(user);
  } catch (err) {
    res.statusCode = 500;
    return res.json({ Error: 'Something went wrong updating email' });
  }
});

// Update own account privacy (private accounts, finding F-4). Only the
// caller's own flag can change: the target row is always the caller.
// Switching to private keeps every existing friendship (approved
// follows); switching to public does not auto-approve pending follow
// requests, which stay pending until approved or declined.
userRoutes.put('/api/users/me/privacy', async (req: Request, res: Response, next: NextFunction) => {
  if (typeof req.body.private !== 'boolean') {
    res.statusCode = 400;
    return res.json({ Error: 'Missing private' });
  }
  try {
    const user = await updateUserPrivacy(parseInt(res.locals.user.id), req.body.private);
    return res.send(user);
  } catch (err) {
    // Forward to the error pipeline (Sentry, then the final
    // responder): the client gets the same safe generic 500 body
    // this handler used to return directly, and the failure also
    // reaches monitoring instead of being swallowed here.
    return next(err);
  }
});

// Delete user
userRoutes.delete('/api/users/', async (req: Request, res: Response) => {
  try {
    const user = await deleteUser(res.locals.user.uid, prismaCtx);
    return res.send(user);
  } catch (err) {
    res.statusCode = 500;
    return res.json({ Error: 'Something went wrong' });
  }
});

export default userRoutes;
