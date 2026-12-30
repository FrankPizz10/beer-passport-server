import express, { Express, Request, Response } from 'express';
import { calculateCollectionProgress, getUserBadgeCount } from '../DBclient/userBadgeClient';
import { canViewUserActivity } from '../DBclient/privacy';
import { artworkTheme, collectionArtwork } from '../Artwork/catalog';
import { getPrisma } from '../Discovery/db';

const userbadgeRoutes: Express = express();

// Get user badges by user id
userbadgeRoutes.get('/api/userbadges/', async (req: Request, res: Response) => {
  try {
    const userBadges = await calculateCollectionProgress(parseInt(res.locals.user.id));
    if (!userBadges) {
      res.statusCode = 404;
      return res.json({ Error: 'UserBadges not found' });
    }
    const collections = await collectionArtwork(
      getPrisma(),
      userBadges.map(b => b.collection),
      artworkTheme(req.query.theme),
    );
    return res.send(
      userBadges.map((badge, index) => ({ ...badge, collection: collections[index] })),
    );
  } catch (err) {
    res.statusCode = 500;
    return res.json({ Error: 'Something went wrong' });
  }
});

// Get badge count
userbadgeRoutes.get('/api/userbadges/completedcount', async (req: Request, res: Response) => {
  try {
    const badgeCount = await getUserBadgeCount(parseInt(res.locals.user.id));
    return res.send({ badgeCount: badgeCount });
  } catch (err) {
    res.statusCode = 500;
    return res.json({ Error: 'Something went wrong with user badge count' });
  }
});

// Used to get friends badges
userbadgeRoutes.get('/api/userbadges/:id', async (req: Request, res: Response) => {
  try {
    // Private accounts (finding F-4): another user's badge history is
    // activity, visible only to the owner and approved follows.
    if (!(await canViewUserActivity(parseInt(res.locals.user.id), parseInt(req.params.id)))) {
      res.statusCode = 403;
      return res.json({ Error: 'This account is private' });
    }
    const userBadges = await calculateCollectionProgress(parseInt(req.params.id));
    if (!userBadges) {
      res.statusCode = 404;
      return res.json({ Error: 'UserBadges not found' });
    }
    const collections = await collectionArtwork(
      getPrisma(),
      userBadges.map(b => b.collection),
      artworkTheme(req.query.theme),
    );
    return res.send(
      userBadges.map((badge, index) => ({ ...badge, collection: collections[index] })),
    );
  } catch (err) {
    res.statusCode = 500;
    return res.json({ Error: 'Something went wrong' });
  }
});

export default userbadgeRoutes;
