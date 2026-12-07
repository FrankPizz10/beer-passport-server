const { PrismaClient } = require('@prisma/client');

const databaseUrl = process.env.DATABASE_URL;
const databaseHost = databaseUrl ? new URL(databaseUrl).hostname : '';
if (!['postgres', 'localhost', '127.0.0.1'].includes(databaseHost)) {
  throw new Error('Local fixtures may only be written to the local Postgres service.');
}

const prisma = new PrismaClient();

async function seedLocalFixtures() {
  const category = await prisma.categories.upsert({
    where: { cat_name: 'Local Demo Category' },
    update: {},
    create: { cat_name: 'Local Demo Category' },
  });
  const style = await prisma.styles.upsert({
    where: { style_name: 'Local Demo Pale Ale' },
    update: { cat_id: category.id },
    create: { cat_id: category.id, style_name: 'Local Demo Pale Ale' },
  });
  const brewery = await prisma.breweries.upsert({
    where: { name: 'Local Demo Brewery' },
    update: {},
    create: {
      name: 'Local Demo Brewery',
      city: 'Simulator City',
      state: 'Local',
      country: 'Test Data',
      descript: 'Synthetic brewery record for local simulator testing.',
    },
  });
  const beer = await prisma.beers.upsert({
    where: {
      brewery_id_name: { brewery_id: brewery.id, name: 'Local Demo IPA' },
    },
    update: { cat_id: category.id, style_id: style.id },
    create: {
      brewery_id: brewery.id,
      name: 'Local Demo IPA',
      cat_id: category.id,
      style_id: style.id,
      abv: 5.5,
      ibu: 42,
      descript: 'Synthetic beer record for local simulator testing.',
    },
  });
  const collection = await prisma.collections.upsert({
    where: { name: 'Local Demo Flight' },
    update: {},
    create: {
      name: 'Local Demo Flight',
      difficulty: 1,
      description: 'Synthetic collection for local simulator testing.',
    },
  });
  await prisma.collection_beers.upsert({
    where: {
      collection_id_beer_id: { collection_id: collection.id, beer_id: beer.id },
    },
    update: {},
    create: { collection_id: collection.id, beer_id: beer.id },
  });
  console.log('Local synthetic catalog fixtures are ready.');
}

seedLocalFixtures()
  .catch(error => {
    console.error('Failed to seed local fixtures.', error);
    process.exitCode = 1;
  })
  .finally(async () => prisma.$disconnect());
