const UID = 'local-riley';
const EMAIL = 'riley@beerpassport.test';

function validateEnvironment(env) {
  let url;
  try {
    url = new URL(env.DATABASE_URL);
  } catch {
    throw new Error('A valid local DATABASE_URL is required.');
  }
  if (
    env.ENVIRONMENT !== 'DEV' ||
    !['postgresql:', 'postgres:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', 'postgres'].includes(url.hostname) ||
    url.pathname !== '/beerpassport_dev' ||
    [...url.searchParams].some(([key, value]) => key !== 'schema' || value !== 'public') ||
    url.hash ||
    !['127.0.0.1:9099', 'localhost:9099', 'host.docker.internal:9099'].includes(
      env.FIREBASE_AUTH_EMULATOR_HOST,
    ) ||
    env.FIREBASE_PROJECT_ID !== 'beerpassport-b31d8'
  ) {
    throw new Error('Requires DEV, the local beerpassport_dev database and the local Auth Emulator.');
  }
}

function buildActivity(userId, collections) {
  const ids = [...new Set(collections.flatMap(c => c.beerIds))];
  const beers = ids.map((beerId, index) => ({
    user_id: userId,
    beer_id: beerId,
    liked: index % 2 === 0,
  }));
  const badges = collections.flatMap(c => {
    const unique = [...new Set(c.beerIds)];
    const tried = unique.filter(id => ids.includes(id)).length;
    if (!unique.length || tried !== unique.length) return [];
    return [{
      user_id: userId,
      collection_id: c.id,
      earned: true,
      progress: 1,
      earned_at: new Date(),
    }];
  });
  return { beers, badges };
}

async function run(prisma, auth, apply, log = console.log) {
  const user = await prisma.users.findUnique({
    where: { uid: UID },
    select: { id: true, email: true, user_name: true },
  });
  if (!user || user.email !== EMAIL || user.user_name !== 'local_riley') {
    throw new Error('Riley profile missing or identity mismatch. Provision the local fixture first.');
  }
  const authUser = await auth.getUser(UID);
  if (authUser.email !== EMAIL || authUser.disabled) {
    throw new Error('Riley Auth Emulator identity does not match or is disabled.');
  }
  // Select existing catalog entries only. The second collection remains in progress.
  const names = ['Local Fresh Finds', 'Local Classic Styles'];
  const rows = await prisma.collections.findMany({
    where: { name: { in: names }, retired_at: null },
    include: {
      collection_beers: {
        where: { beers: { archived_at: null } },
        select: { beer_id: true },
        orderBy: { beer_id: 'asc' },
      },
    },
  });
  const ordered = names.map(name => rows.find(row => row.name === name));
  if (ordered.some(row => !row || row.collection_beers.length < 2)) {
    throw new Error('Local fixture collections need at least two active beers each.');
  }
  const collections = ordered.map(row => ({
    id: row.id,
    beerIds: row.collection_beers.map(b => b.beer_id),
  }));
  const first = collections[0].beerIds;
  const second = collections[1].beerIds.filter(id => !first.includes(id));
  if (second.length < 2) throw new Error('Need two distinct beers in the second collection.');
  const activity = buildActivity(user.id, [
    collections[0],
    { id: collections[1].id, beerIds: second.slice(0, 1) },
  ]);
  // Only the complete collection can be earned by this fixture.
  activity.badges = activity.badges.filter(b => b.collection_id === collections[0].id);
  const existing = await prisma.user_beers.findMany({
    where: { user_id: user.id, beer_id: { in: activity.beers.map(b => b.beer_id) } },
    select: { beer_id: true },
  });
  log('Riley local activity: ' + activity.beers.length + ' candidate beers, ' +
    (activity.beers.length - existing.length) + ' missing. One completed collection candidate.');
  if (!apply) {
    log('Preview only. Use --apply to add missing records.');
    return;
  }
  await prisma.$transaction(async tx => {
    await tx.user_beers.createMany({ data: activity.beers, skipDuplicates: true });
    await tx.user_badges.createMany({ data: activity.badges, skipDuplicates: true });
  });
  log('Missing Riley activity added. Existing records were preserved.');
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log('Usage: node scripts/riley-local-activity.cjs [--apply]\nDefault: preview local Riley activity. --apply adds missing beer logs and a badge.');
    return;
  }
  if (args.some(arg => arg !== '--apply')) throw new Error('Unknown option. Use --help.');
  validateEnvironment(process.env);
  // Load clients only after validating the local environment.
  const { PrismaClient } = require('@prisma/client');
  const { PrismaPg } = require('@prisma/adapter-pg');
  const admin = require('firebase-admin');
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
  const app = admin.initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID }, 'riley-activity');
  try {
    await run(prisma, admin.auth(app), args.includes('--apply'));
  } finally {
    await prisma.$disconnect();
    await app.delete();
  }
}

module.exports = { validateEnvironment, buildActivity, run };
if (require.main === module) {
  main().catch(error => {
    console.error('Riley fixture failed:', error.message);
    process.exitCode = 1;
  });
}
