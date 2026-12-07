const fs = require('node:fs');
const path = require('node:path');
const csv = require('csv-parser');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');

const databaseUrl = process.env.DATABASE_URL;
const database = databaseUrl ? new URL(databaseUrl) : null;
const databaseName = database?.pathname.slice(1);

if (
  process.env.ENVIRONMENT !== 'DEV' ||
  !database ||
  !['postgres', 'localhost', '127.0.0.1'].includes(database.hostname) ||
  databaseName !== 'beerpassport_dev'
) {
  throw new Error(
    'Local catalog fixtures require ENVIRONMENT=DEV and the local beerpassport_dev database.',
  );
}

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: databaseUrl }),
});
const DATA_DIRECTORY = path.join(__dirname, '..', 'data');
const BATCH_SIZE = 500;

function readCsv(fileName) {
  return new Promise((resolve, reject) => {
    const rows = [];
    fs.createReadStream(path.join(DATA_DIRECTORY, fileName))
      .pipe(csv())
      .on('data', row => rows.push(row))
      .on('end', () => resolve(rows))
      .on('error', reject);
  });
}

function batches(values) {
  const result = [];
  for (let index = 0; index < values.length; index += BATCH_SIZE) {
    result.push(values.slice(index, index + BATCH_SIZE));
  }
  return result;
}

function positiveInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function optionalNumber(value) {
  if (value == null || String(value).trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

async function createManyInBatches(model, rows) {
  let count = 0;
  for (const batch of batches(rows)) {
    const result = await model.createMany({ data: batch, skipDuplicates: true });
    count += result.count;
  }
  return count;
}

async function seedCatalogSnapshot() {
  const [categoryRows, styleRows, breweryRows, beerRows] = await Promise.all([
    readCsv('categories.csv'),
    readCsv('styles.csv'),
    readCsv('breweries.csv'),
    readCsv('beers.csv'),
  ]);

  const categoryCount = await createManyInBatches(
    prisma.categories,
    categoryRows
      .filter(row => row.cat_name?.trim())
      .map(row => ({ cat_name: row.cat_name.trim() })),
  );
  const storedCategories = await prisma.categories.findMany({
    select: { id: true, cat_name: true },
  });
  const categoryIdBySourceId = new Map(
    categoryRows
      .map(row => [positiveInteger(row.id), row.cat_name?.trim()])
      .filter(([sourceId, name]) => sourceId && name)
      .map(([sourceId, name]) => [
        sourceId,
        storedCategories.find(category => category.cat_name === name)?.id,
      ])
      .filter(([, targetId]) => targetId),
  );
  const styleCount = await createManyInBatches(
    prisma.styles,
    styleRows
      .filter(row => row.style_name?.trim())
      .map(row => ({
        style_name: row.style_name.trim(),
        cat_id: categoryIdBySourceId.get(positiveInteger(row.cat_id)) ?? null,
      })),
  );
  const storedStyles = await prisma.styles.findMany({
    select: { id: true, style_name: true },
  });
  const styleIdBySourceId = new Map(
    styleRows
      .map(row => [positiveInteger(row.id), row.style_name?.trim()])
      .filter(([sourceId, name]) => sourceId && name)
      .map(([sourceId, name]) => [
        sourceId,
        storedStyles.find(style => style.style_name === name)?.id,
      ])
      .filter(([, targetId]) => targetId),
  );

  const breweryCount = await createManyInBatches(
    prisma.breweries,
    breweryRows
      .filter(row => row.name?.trim())
      .map(row => ({
        name: row.name.trim(),
        address1: row.address1?.trim() ?? '',
        address2: row.address2?.trim() ?? '',
        city: row.city?.trim() ?? '',
        state: row.state?.trim() ?? '',
        code: row.code?.trim() ?? '',
        country: row.country?.trim() ?? '',
        phone: row.phone?.trim() ?? '',
        website: row.website?.trim() ?? '',
        descript: row.descript?.trim() ?? '',
      })),
  );
  const storedBreweries = await prisma.breweries.findMany({
    select: { id: true, name: true },
  });
  const breweryIdBySourceId = new Map(
    breweryRows
      .map(row => [positiveInteger(row.id), row.name?.trim()])
      .filter(([sourceId, name]) => sourceId && name)
      .map(([sourceId, name]) => [
        sourceId,
        storedBreweries.find(brewery => brewery.name === name)?.id,
      ])
      .filter(([, targetId]) => targetId),
  );

  const mappedBeers = beerRows.flatMap(row => {
    const name = row.name?.trim();
    const breweryId = breweryIdBySourceId.get(positiveInteger(row.brewery_id));
    if (!name || !breweryId) return [];

    return [
      {
        brewery_id: breweryId,
        name,
        cat_id: categoryIdBySourceId.get(positiveInteger(row.cat_id)) ?? null,
        style_id: styleIdBySourceId.get(positiveInteger(row.style_id)) ?? null,
        abv: optionalNumber(row.abv),
        ibu: optionalNumber(row.ibu),
        srm: optionalNumber(row.srm),
        upc: row.upc?.trim() || null,
        descript: row.descript?.trim() || null,
      },
    ];
  });
  const beerCount = await createManyInBatches(prisma.beers, mappedBeers);

  console.log(
    `Local catalog snapshot ready: ${categoryRows.length} categories, ${styleRows.length} styles, ${breweryRows.length} breweries, ${beerRows.length} beers (${mappedBeers.length} beers mapped).`,
  );
  console.log(
    `Added ${categoryCount} categories, ${styleCount} styles, ${breweryCount} breweries, and ${beerCount} beers; duplicate rows were left unchanged.`,
  );
}

async function seedSyntheticFixtures() {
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

  const demoCollection = await prisma.collections.upsert({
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
      collection_id_beer_id: {
        collection_id: demoCollection.id,
        beer_id: beer.id,
      },
    },
    update: {},
    create: { collection_id: demoCollection.id, beer_id: beer.id },
  });

  const sampleBeers = await prisma.beers.findMany({
    where: { brewery_id: { not: null }, archived_at: null },
    select: { id: true },
    orderBy: { id: 'asc' },
    take: 32,
  });
  const collectionFixtures = [
    { name: 'Local Fresh Finds', offset: 0, difficulty: 1 },
    { name: 'Local Classic Styles', offset: 8, difficulty: 2 },
    { name: 'Local Beer World Tour', offset: 16, difficulty: 3 },
    { name: 'Local Brewery Sampler', offset: 24, difficulty: 2 },
  ];

  for (const fixture of collectionFixtures) {
    const collection = await prisma.collections.upsert({
      where: { name: fixture.name },
      update: { difficulty: fixture.difficulty },
      create: {
        name: fixture.name,
        difficulty: fixture.difficulty,
        description: 'Synthetic collection for local simulator testing.',
      },
    });
    const membership = sampleBeers
      .slice(fixture.offset, fixture.offset + 8)
      .map(item => ({ collection_id: collection.id, beer_id: item.id }));
    await createManyInBatches(prisma.collection_beers, membership);
  }

  console.log('Synthetic local demo brewery, beer, and collections are ready.');
}

async function main() {
  await seedCatalogSnapshot();
  await seedSyntheticFixtures();
}

main()
  .catch(error => {
    console.error('Failed to seed local catalog data.', error);
    process.exitCode = 1;
  })
  .finally(async () => prisma.$disconnect());
