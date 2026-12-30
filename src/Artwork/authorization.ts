import { Request, Response, NextFunction } from 'express';
import { PrismaClient } from '@prisma/client';
import { admin } from '../Firebase/firebase';

// Match the admin application's current access model. Firebase establishes
// identity only; the owner UID and current database grants establish access.
export function artworkAuthorization(
  getDb: () => PrismaClient | Promise<PrismaClient>,
  verify: (token: string) => Promise<{ uid?: string; user_id?: string }> = token =>
    admin.auth().verifyIdToken(token),
  owner: () => string | undefined = () => process.env.ADMIN_OWNER_UID,
) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const header = req.headers.authorization;
    const match = header && /^Bearer ([^\s]+)$/i.exec(header);
    if (!match || match[1] === 'undefined')
      return res.status(401).json({ message: 'Unauthorized' });
    let uid: string | undefined;
    try {
      const token = await verify(match[1]);
      uid = token.uid || token.user_id;
    } catch (e) {
      const code = (e as { code?: string })?.code;
      return res
        .status(code?.startsWith('auth/') ? 401 : 503)
        .json({ message: 'Authentication unavailable or invalid' });
    }
    if (!uid || uid.length > 128) return res.status(401).json({ message: 'Unauthorized' });
    const ownerUid = owner();
    if (!ownerUid) return res.status(503).json({ message: 'Admin access unavailable' });
    try {
      const db = await getDb();
      const user = await db.users.findUnique({ where: { uid }, select: { id: true } });
      if (!user) return res.status(401).json({ message: 'Unauthorized' });
      const role =
        uid === ownerUid
          ? 'owner'
          : (await db.admin_access_grants.findUnique({ where: { uid }, select: { uid: true } }))
          ? 'admin'
          : null;
      if (!role) return res.status(403).json({ message: 'Unauthorized Admin' });
      res.locals.firebaseUid = uid;
      res.locals.user = user;
      res.locals.adminRole = role;
      return next();
    } catch {
      return res.status(503).json({ message: 'Admin access unavailable' });
    }
  };
}

export function artworkOwner(_req: Request, res: Response, next: NextFunction) {
  if (res.locals.adminRole !== 'owner')
    return res.status(403).json({ message: 'Owner access required' });
  return next();
}
