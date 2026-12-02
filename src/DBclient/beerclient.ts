import { Prisma } from '@prisma/client';
import { prismaCtx } from '../index';

export const getBeerByCategory = async (cat: string) => {
  // Get category that contains cat
  const category = await prismaCtx.prisma.categories.findFirst({
    where: {
      archived_at: null,
      cat_name: {
        contains: cat,
      },
    },
  });
  if (!category) return [];
  const id = category.id;
  const beers = await prismaCtx.prisma.beers.findMany({
    where: {
      archived_at: null,
      cat_id: {
        equals: id,
      },
    },
    select: {
      id: true,
      name: true,
    },
  });
  return beers.splice(0, 20);
};

export const getBeerById = async (
  id: number,
  includeCategory: boolean,
  includeBrewery: boolean,
  includeStyle: boolean,
) => {
  const beer = await prismaCtx.prisma.beers.findUnique({
    where: {
      id: id,
    },
    include: {
      category: includeCategory,
      brewery: includeBrewery,
      style: includeStyle,
    },
  });
  return beer;
};

export const getCollectionById = async (collectionId: number) => {
  const collections = await prismaCtx.prisma.collections.findFirst({
    where: {
      id: collectionId,
      retired_at: null,
    },
  });
  return collections;
};

export const getBeersByCollectionId = async (collectionId: number) => {
  const beers = await prismaCtx.prisma.collection_beers.findMany({
    where: {
      collection_id: collectionId,
      collections: { retired_at: null },
      beers: { archived_at: null },
    },
  });
  return beers;
};

export const getCollectionsByBeerId = async (beerId: number) => {
  const collections = await prismaCtx.prisma.collection_beers.findMany({
    where: {
      beer_id: beerId,
      collections: { retired_at: null },
    },
  });
  return collections;
};

export const getCollectionBeerByCollectionIdAndBeerId = async (
  collection_id: number,
  beer_id: number,
) => {
  const collectionBeer = await prismaCtx.prisma.collection_beers.findUnique({
    where: {
      collection_id_beer_id: {
        collection_id: collection_id,
        beer_id: beer_id,
      },
    },
  });
  if (!collectionBeer) return null;
  const activeCollection = await prismaCtx.prisma.collections.findFirst({
    where: { id: collection_id, retired_at: null },
    select: { id: true },
  });
  return activeCollection ? collectionBeer : null;
};

export const getBeersByBrewery = async (breweryId: number) => {
  const beers = await prismaCtx.prisma.beers.findMany({
    where: {
      brewery_id: breweryId,
      archived_at: null,
    },
  });
  return beers;
};

export const getBeersByCategory = async (catId: number, limit?: number) => {
  const beers = await prismaCtx.prisma.beers.findMany({
    where: {
      cat_id: catId,
      archived_at: null,
    },
    select: {
      id: true,
      name: true,
      cat_id: true,
    },
    take: limit,
  });
  return beers;
};

export const getBeerGroupsByBrewery = async () => {
  const beers = await prismaCtx.prisma.beers.groupBy({
    by: ['brewery_id'],
    where: { archived_at: null },
    _count: {
      id: true,
    },
  });
  return beers;
};

export const getTopLikedBeers = async (beerQuantity: number, catId?: number) => {
  const topLikedBeers = await prismaCtx.prisma.user_beers.groupBy({
    by: ['beer_id'],
    where: {
      liked: true,
      beers: { archived_at: null },
    },
    orderBy: {
      _count: {
        liked: 'desc',
      },
    },
    take: beerQuantity,
  });

  return getTopBeersHelper(topLikedBeers, beerQuantity, catId);
};

// Get trending beers that were liked and updated in the last week
export const getTrendingBeers = async (beerQuantity: number, catId?: number) => {
  // Get top trending beers
  const topTrendingBeers = await prismaCtx.prisma.user_beers.groupBy({
    by: ['beer_id'],
    where: {
      liked: true,
      beers: { archived_at: null },
      updated_at: {
        gte: new Date(new Date().getDate() - 7), // Filter updated_at within the last 7 days
      },
    },
    orderBy: {
      _count: {
        liked: 'desc',
      },
    },
    take: beerQuantity,
  });
  // If there are not enough top trending beers, get top liked beers
  let topLikedBeers;
  if (!topTrendingBeers || topTrendingBeers.length < beerQuantity) {
    topLikedBeers = await prismaCtx.prisma.user_beers.groupBy({
      by: ['beer_id'],
      where: {
        liked: true,
        beers: { archived_at: null },
      },
      orderBy: {
        _count: {
          liked: 'desc',
        },
      },
      take: beerQuantity,
    });
  }
  let combinedBeers;
  // Add topliked beers to top trending beers if they are not already there
  if (topLikedBeers) {
    combinedBeers = topTrendingBeers.concat(
      topLikedBeers.filter(
        beer => !topTrendingBeers.some(trendingBeer => trendingBeer.beer_id === beer.beer_id),
      ),
    );
  }
  if (!combinedBeers && topTrendingBeers && topTrendingBeers.length == 0) {
    return getTopBeersHelper([], beerQuantity, catId);
  } else if (combinedBeers) {
    return getTopBeersHelper(combinedBeers, beerQuantity, catId);
  }
  return getTopBeersHelper(topTrendingBeers, beerQuantity, catId);
};

const getTopBeersHelper = async (
  topBeers: Prisma.PickArray<Prisma.User_beersGroupByOutputType, 'beer_id'[]>[],
  beerQuantity: number,
  catId?: number,
) => {
  // First get the top liked beers
  const beers: { id: number; name: string; cat_id: number | null }[] = [];
  for (const beer of topBeers) {
    const beerInfo = await prismaCtx.prisma.beers.findUnique({
      where: {
        id: beer.beer_id,
      },
      select: {
        id: true,
        name: true,
        cat_id: true,
        archived_at: true,
      },
    });
    if (beerInfo && !beerInfo.archived_at && (!catId || beerInfo.cat_id === catId)) {
      beers.push({ id: beerInfo.id, name: beerInfo.name, cat_id: beerInfo.cat_id });
    }
  }
  // If there are not enough top liked beers, get extra beers
  const extraBeers: { id: number; name: string; cat_id: number | null }[] = [];
  if (!catId) {
    if (beers.length < beerQuantity) {
      const allBeers = await prismaCtx.prisma.beers.findMany({
        select: {
          id: true,
          name: true,
          last_mod: true,
          cat_id: true,
        },
        where: {
          archived_at: null,
          NOT: {
            id: {
              in: beers.map(beer => beer.id),
            },
          },
        },
        take: beerQuantity - beers.length,
      });
      extraBeers.push(...allBeers);
    }
  } else {
    if (beers.length < beerQuantity) {
      // const extra = await getBeersByCategory(catId, beerQuantity - beers.length);
      const extra = await prismaCtx.prisma.beers.findMany({
        select: {
          id: true,
          name: true,
          last_mod: true,
          cat_id: true,
        },
        where: {
          cat_id: catId,
          archived_at: null,
          NOT: {
            id: {
              in: beers.map(beer => beer.id),
            },
          },
        },
        take: beerQuantity - beers.length,
      });
      extraBeers.push(...extra);
    }
  }
  return [...beers, ...extraBeers];
};
