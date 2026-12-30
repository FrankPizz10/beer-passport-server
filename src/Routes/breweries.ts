import express, { Express } from 'express';
import { getBeersByBrewery } from '../DBclient/beerclient';
import { prismaCtx } from '..';
import { artworkTheme, catalogArtwork } from '../Artwork/catalog';

const brewereyRoutes: Express = express();

// Get all breweries basic info
brewereyRoutes.get('/api/breweries/basic', async (req, res) => {
  try {
    const breweries = await prismaCtx.prisma.breweries.findMany({
      where: { archived_at: null },
      select: {
        id: true,
        name: true,
        last_mod: true,
      },
    });
    return res.send(breweries);
  } catch (err) {
    res.statusCode = 500;
    return res.json({ Error: 'Something went wrong getting breweries' });
  }
});

// Get all breweries
brewereyRoutes.get('/api/breweries', async (req, res) => {
  try {
    const breweries = await prismaCtx.prisma.breweries.findMany({ where: { archived_at: null } });
    return res.send(breweries);
  } catch (err) {
    res.statusCode = 500;
    return res.json({ Error: 'Something went wrong getting breweries' });
  }
});

// Get most popular breweries by liked beers count from users
brewereyRoutes.get('/api/breweries/popular', async (req, res) => {
  try {
    let breweryQuantity = 20; // Default value if quantity is not provided or invalid
    if (req.query.quantity) {
      const parsedQuantity = parseInt(req.query.quantity as string, 10);
      if (!isNaN(parsedQuantity) && parsedQuantity > 0 && parsedQuantity < 100) {
        // Set breweryQuantity to the parsed value if it's a valid positive integer
        breweryQuantity = parsedQuantity;
      }
    }
    const breweriesWithMostLikedBeers = await prismaCtx.prisma.$queryRaw`
      SELECT breweries.id, breweries.name, COUNT(user_beers.id) as liked_beers_count
          FROM breweries
          LEFT JOIN beers ON breweries.id = beers.brewery_id
          LEFT JOIN user_beers ON beers.id = user_beers.beer_id
          WHERE user_beers.liked = true AND breweries.archived_at IS NULL AND beers.archived_at IS NULL
          GROUP BY breweries.id
          ORDER BY liked_beers_count DESC
          LIMIT ${breweryQuantity};
      `;
    const basicBreweries = (
      breweriesWithMostLikedBeers as { id: number; name: string; liked_beers_count: number }[]
    ).map(brewery => {
      return {
        id: brewery.id,
        name: brewery.name,
      };
    });
    if (!basicBreweries) {
      res.statusCode = 404;
      return res.json({ Error: 'Popular breweries not found' });
    }
    if (basicBreweries.length < breweryQuantity) {
      const extraBreweries = await prismaCtx.prisma.breweries.findMany({
        select: {
          id: true,
          name: true,
        },
        where: {
          archived_at: null,
          NOT: {
            id: {
              in: basicBreweries.map(brewery => brewery.id),
            },
          },
        },
        take: breweryQuantity - basicBreweries.length,
      });
      basicBreweries.push(...extraBreweries);
    }
    return res.send(basicBreweries);
  } catch (err) {
    res.statusCode = 500;
    return res.json({ Error: 'Something went wrong getting popular breweries' });
  }
});

// Get brewery by id
brewereyRoutes.get('/api/breweries/:id', async (req, res) => {
  try {
    const brewery = await prismaCtx.prisma.breweries.findUnique({
      where: {
        id: parseInt(req.params.id),
      },
    });
    if (!brewery || brewery.archived_at) {
      res.statusCode = 404;
      return res.json({ Error: 'Brewery not found' });
    }
    const artwork = await catalogArtwork(
      prismaCtx.prisma,
      [{ type: 'brewery', id: brewery.id }],
      artworkTheme(req.query.theme),
    );
    return res.send({ ...brewery, ...(artwork ? { artwork: artwork[0] } : {}) });
  } catch (err) {
    res.statusCode = 500;
    return res.json({ Error: 'Something went wrong getting brewery' });
  }
});

// Get beers by brewery
brewereyRoutes.get('/api/breweries/:id/beers', async (req, res) => {
  try {
    const beers = await getBeersByBrewery(parseInt(req.params.id));
    return res.send(beers);
  } catch (err) {
    res.statusCode = 500;
    return res.json({ Error: 'Something went wrong getting beers by brewery' });
  }
});

// Get beers group by brewery
// brewereyRoutes.get('/api/breweries', async (req, res) => {
//   try {
//     const beerGroups = await getBeerGroupsByBrewery();
//     return res.send(beerGroups);
//   } catch (err) {
//     res.statusCode = 500;
//     return res.json({ Error: 'Something went wrong getting beers by brewery' });
//   }
// });

export default brewereyRoutes;
