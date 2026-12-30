import express, { Express, Request, Response } from 'express';
import { getCollections } from '../DBclient/gettableinfo';
import { getBeersByCollectionId, getCollectionById } from '../DBclient/beerclient';
import { prismaCtx } from '..';
import { artworkTheme, collectionArtwork } from '../Artwork/catalog';

const collectionRoutes: Express = express();

// Get all collections
collectionRoutes.get('/api/collections', async (req: Request, res: Response) => {
  const collections = await getCollections();
  return res.send(
    await collectionArtwork(prismaCtx.prisma, collections, artworkTheme(req.query.theme)),
  );
});

// Get collection by id
collectionRoutes.get('/api/collections/:id', async (req: Request, res: Response) => {
  try {
    const collection = await getCollectionById(parseInt(req.params.id));
    if (!collection) {
      res.statusCode = 404;
      return res.json({ Error: 'Collection not found' });
    }
    const [result] = await collectionArtwork(
      prismaCtx.prisma,
      [collection],
      artworkTheme(req.query.theme),
    );
    return res.send(result);
  } catch (err) {
    res.statusCode = 500;
    return res.json({ Error: 'Something went wrong' });
  }
});

// Get collection by name
collectionRoutes.get('/api/collections/name/:name', async (req: Request, res: Response) => {
  try {
    const collection = await prismaCtx.prisma.collections.findFirst({
      where: {
        name: req.params.name,
      },
    });
    if (!collection) {
      res.statusCode = 404;
      return res.json({ Error: 'Collection not found' });
    }
    const [result] = await collectionArtwork(
      prismaCtx.prisma,
      [collection],
      artworkTheme(req.query.theme),
    );
    return res.send(result);
  } catch (err) {
    res.statusCode = 500;
    return res.json({ Error: 'Something went wrong' });
  }
});

// Get all beers in a collection
collectionRoutes.get('/api/collections/:id/beers', async (req: Request, res: Response) => {
  try {
    const beers = await getBeersByCollectionId(parseInt(req.params.id));
    if (!beers) {
      res.statusCode = 404;
      return res.json({ Error: 'Collection not found' });
    }
    return res.send(beers);
  } catch (err) {
    res.statusCode = 500;
    return res.json({ Error: 'Something went wrong' });
  }
});

export default collectionRoutes;
