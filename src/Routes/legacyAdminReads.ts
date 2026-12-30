import { Router, Request, Response, NextFunction } from 'express';
import { PrismaClient } from '@prisma/client';
import { admin } from '../Firebase/firebase';

// Keep the legacy response shape while excluding credentials and activity.
const operationalUser = {
  id: true,
  user_name: true,
  private: true,
  created_at: true,
  updated_at: true,
} as const;
const ownerUser = {
  ...operationalUser,
  uid: true,
  email: true,
  age: true,
  avatar_id: true,
} as const;

const ownerOnly = (_req: Request, res: Response, next: NextFunction) => {
  if (res.locals.adminRole !== 'owner')
    return res.status(403).json({ message: 'Owner access required' });
  return next();
};

// Legacy writes bypass the guarded catalog and owner-approval workflows.
export const blockLegacyWrites = (req: Request, res: Response, next: NextFunction) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  return res.status(403).json({ message: 'Legacy admin writes are disabled.' });
};

export function legacyAdminReads(getDb: () => PrismaClient) {
  const router = Router();
  const selectFor = (res: Response) =>
    res.locals.adminRole === 'owner' ? ownerUser : operationalUser;

  router.get('/', (_req, res) => res.send('Success!'));

  router.get('/users', async (_req, res) => {
    try {
      const users = await getDb().users.findMany({ select: selectFor(res) });
      return res.json(users);
    } catch {
      return res.status(500).json({ Error: 'Something went wrong' });
    }
  });

  router.get('/users/:id', async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id) || !Number.isSafeInteger(Number(req.params.id)))
      return res.status(400).json({ Error: 'Invalid user id' });
    try {
      const user = await getDb().users.findUnique({
        where: { id: Number(req.params.id) },
        select: selectFor(res),
      });
      if (!user) return res.status(404).json({ Errror: 'User not found' });
      return res.json(user);
    } catch {
      return res.status(500).json({ Error: 'Something went wrong' });
    }
  });

  router.get('/userbyuid/:uid', ownerOnly, async (req, res) => {
    try {
      const user = await getDb().users.findUnique({
        where: { uid: req.params.uid },
        select: ownerUser,
      });
      if (!user) return res.status(404).json({ Error: 'User not found' });
      return res.json(user);
    } catch {
      return res.status(500).json({ Error: 'Something went wrong' });
    }
  });

  router.get('/firebaseusers', ownerOnly, async (_req, res) => {
    try {
      const listUsers = await admin.auth().listUsers();
      return res.json(
        listUsers.users.map(user => ({
          uid: user.uid,
          email: user.email,
          createdAt: user.metadata.creationTime,
          lastSignedInAt: user.metadata.lastSignInTime,
        })),
      );
    } catch {
      return res.status(500).json({ Error: 'Error listing users' });
    }
  });

  return router;
}
