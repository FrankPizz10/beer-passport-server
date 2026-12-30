import { Router, Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import {
  ArtworkTargetError,
  artworkTarget,
  artworkTheme,
  artworkSigner,
  selectedAvatar,
} from '../Artwork/catalog';
import { resolveArtworkBatch } from '../Artwork/resolver';

// The parent API applies its normal authentication middleware.
export function catalogArtworkRouter(getDb: () => PrismaClient) {
  const router = Router();
  // User selections are read only for the owner, public accounts, or an
  // approved friend of a private account. Pending follows grant no access.
  router.get('/artwork/users/:id/avatar', async (req: Request, res: Response) => {
    res.set('Cache-Control', 'private, no-store');
    const viewer = Number(res.locals.user?.id);
    if (!Number.isSafeInteger(viewer) || viewer < 1)
      return res.status(401).json({ error: { code: 'unauthorized' } });
    if (
      !/^[1-9]\d*$/.test(req.params.id) ||
      Number(req.params.id) > 2147483647 ||
      Object.keys(req.query).some(k => k !== 'theme') ||
      (req.query.theme !== undefined &&
        (typeof req.query.theme !== 'string' || !['day', 'night'].includes(req.query.theme)))
    )
      return res.status(400).json({ error: { code: 'invalid_artwork_request' } });
    try {
      const db = getDb();
      const id = Number(req.params.id);
      const user = await db.users.findUnique({
        where: { id },
        select: { id: true, private: true, avatar_id: true },
      });
      if (!user) return res.status(404).json({ error: { code: 'artwork_target_not_found' } });
      if (user.private && viewer !== id) {
        const friend = await db.friends.findFirst({
          where: {
            OR: [
              { user_1: viewer, user_2: id },
              { user_1: id, user_2: viewer },
            ],
          },
          select: { id: true },
        });
        if (!friend) return res.status(403).json({ error: { code: 'private_account' } });
      }
      const artwork = await selectedAvatar(db, user.avatar_id, artworkTheme(req.query.theme));
      if (!artwork) return res.status(503).json({ error: { code: 'artwork_unavailable' } });
      return res.json({ artwork });
    } catch {
      return res.status(503).json({ error: { code: 'artwork_unavailable' } });
    }
  });
  router.get('/artwork/:type/:id', async (req: Request, res: Response) => {
    if (
      Object.keys(req.query).some(k => k !== 'theme') ||
      (req.query.theme !== undefined && !['day', 'night'].includes(String(req.query.theme))) ||
      (req.query.theme !== undefined && typeof req.query.theme !== 'string')
    )
      return res.status(400).json({ error: { code: 'invalid_artwork_request' } });
    try {
      const db = getDb();
      const target = await artworkTarget(db, req.params.type, req.params.id);
      if (!target) return res.status(404).json({ error: { code: 'artwork_target_not_found' } });
      const [artwork] = await resolveArtworkBatch(
        db,
        [target],
        artworkTheme(req.query.theme),
        artworkSigner(),
      );
      res.set('Cache-Control', 'private, no-store');
      return res.json({ artwork });
    } catch (error) {
      if (error instanceof ArtworkTargetError)
        return res.status(400).json({ error: { code: 'invalid_artwork_request' } });
      return res.status(503).json({ error: { code: 'artwork_unavailable' } });
    }
  });
  return router;
}
