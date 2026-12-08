const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const admin = require('firebase-admin');

const databaseUrl = process.env.DATABASE_URL;
const database = databaseUrl ? new URL(databaseUrl) : null;
const databaseName = database?.pathname.slice(1);
const allowedEmulatorHosts = new Set([
  'host.docker.internal:9099',
  '127.0.0.1:9099',
  'localhost:9099',
]);

if (
  process.env.ENVIRONMENT !== 'DEV' ||
  !database ||
  !['postgres', 'localhost', '127.0.0.1'].includes(database.hostname) ||
  databaseName !== 'beerpassport_dev' ||
  !allowedEmulatorHosts.has(process.env.FIREBASE_AUTH_EMULATOR_HOST) ||
  process.env.FIREBASE_PROJECT_ID !== 'beerpassport-b31d8'
) {
  throw new Error(
    'Local user fixtures require the local beerpassport_dev database and Firebase Auth Emulator.',
  );
}

const LOCAL_TEST_PASSWORD = 'LocalBeerPassport123!';
const TEST_USERS = [
  {
    uid: 'local-alex',
    email: 'alex@beerpassport.test',
    displayName: 'Alex Local',
    userName: 'local_alex',
    age: 30,
    private: false,
  },
  {
    uid: 'local-jamie',
    email: 'jamie@beerpassport.test',
    displayName: 'Jamie Sample',
    userName: 'local_jamie',
    age: 27,
    private: false,
  },
  {
    uid: 'local-casey',
    email: 'casey@beerpassport.test',
    displayName: 'Casey Private',
    userName: 'local_casey',
    age: 32,
    private: true,
  },
  {
    uid: 'local-riley',
    email: 'riley@beerpassport.test',
    displayName: 'Riley New',
    userName: 'local_riley',
    age: 25,
    private: false,
  },
];

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: databaseUrl }),
});
const firebaseApp = admin.initializeApp(
  { projectId: process.env.FIREBASE_PROJECT_ID },
  'local-test-user-seeder',
);
const auth = admin.auth(firebaseApp);

async function upsertAuthUser(testUser) {
  try {
    await auth.getUser(testUser.uid);
    await auth.updateUser(testUser.uid, {
      email: testUser.email,
      password: LOCAL_TEST_PASSWORD,
      displayName: testUser.displayName,
      emailVerified: true,
      disabled: false,
    });
  } catch (error) {
    if (error.code !== 'auth/user-not-found') throw error;
    await auth.createUser({
      uid: testUser.uid,
      email: testUser.email,
      password: LOCAL_TEST_PASSWORD,
      displayName: testUser.displayName,
      emailVerified: true,
      disabled: false,
    });
  }
}

async function upsertProfile(testUser) {
  return prisma.users.upsert({
    where: { uid: testUser.uid },
    update: {
      email: testUser.email,
      user_name: testUser.userName,
      age: testUser.age,
      private: testUser.private,
    },
    create: {
      uid: testUser.uid,
      email: testUser.email,
      user_name: testUser.userName,
      age: testUser.age,
      private: testUser.private,
    },
  });
}

async function upsertBeerLog(userId, beerIds, likedEvery = 0) {
  for (const [index, beerId] of beerIds.entries()) {
    await prisma.user_beers.upsert({
      where: { user_id_beer_id: { user_id: userId, beer_id: beerId } },
      update: { liked: likedEvery > 0 && (index + 1) % likedEvery === 0 },
      create: {
        user_id: userId,
        beer_id: beerId,
        liked: likedEvery > 0 && (index + 1) % likedEvery === 0,
      },
    });
  }
}

async function upsertBadge(userId, collectionId, progress, earned = false) {
  const earnedAt = earned ? new Date('2026-01-15T12:00:00.000Z') : null;
  await prisma.user_badges.upsert({
    where: {
      user_id_collection_id: { user_id: userId, collection_id: collectionId },
    },
    update: earned ? { earned: true, progress: 1, earned_at: earnedAt } : { progress },
    create: {
      user_id: userId,
      collection_id: collectionId,
      earned,
      progress,
      earned_at: earnedAt,
    },
  });
}

async function seedRelationships(profiles) {
  const alex = profiles.get('local-alex');
  const jamie = profiles.get('local-jamie');
  const casey = profiles.get('local-casey');
  const sortedFriendIds = [alex.id, jamie.id].sort((a, b) => a - b);

  await prisma.friends.upsert({
    where: {
      user_1_user_2: {
        user_1: sortedFriendIds[0],
        user_2: sortedFriendIds[1],
      },
    },
    update: {},
    create: { user_1: sortedFriendIds[0], user_2: sortedFriendIds[1] },
  });
  await prisma.follow_requests.upsert({
    where: {
      requester_id_target_id: {
        requester_id: alex.id,
        target_id: casey.id,
      },
    },
    update: {},
    create: { requester_id: alex.id, target_id: casey.id },
  });

  const notifications = [
    {
      user_id: casey.id,
      type: 'FOLLOW_REQUEST',
      message: 'Alex Local sent you a follow request',
    },
    {
      user_id: jamie.id,
      type: 'NEW_FRIEND',
      message: 'You and Alex Local are now friends',
    },
  ];
  for (const notification of notifications) {
    await prisma.notifications.upsert({
      where: {
        user_id_message: {
          user_id: notification.user_id,
          message: notification.message,
        },
      },
      update: { type: notification.type, viewed: false },
      create: notification,
    });
  }
}

async function seedLocalAdminAccess() {
  const ownerUid = 'local-alex';
  const adminUid = 'local-jamie';
  await prisma.$transaction(async tx => {
    const inserted = await tx.admin_access_grants.createMany({
      data: [{ uid: adminUid, granted_by_uid: ownerUid }],
      skipDuplicates: true,
    });
    if (inserted.count === 1) {
      await tx.admin_access_events.create({
        data: { target_uid: adminUid, actor_uid: ownerUid, action: 'grant' },
      });
    }
  });
}

async function seedActivity(profiles) {
  const collectionNames = ['Local Fresh Finds', 'Local Classic Styles', 'Local Beer World Tour'];
  const collections = await prisma.collections.findMany({
    where: { name: { in: collectionNames } },
    include: { collection_beers: { select: { beer_id: true } } },
  });
  const collectionByName = new Map(collections.map(item => [item.name, item]));
  const fresh = collectionByName.get('Local Fresh Finds');
  const classics = collectionByName.get('Local Classic Styles');
  const world = collectionByName.get('Local Beer World Tour');
  if (!fresh || !classics || !world) {
    throw new Error('Run the local catalog seed before seeding local users.');
  }

  const alex = profiles.get('local-alex');
  const jamie = profiles.get('local-jamie');
  const casey = profiles.get('local-casey');
  await upsertBeerLog(
    alex.id,
    fresh.collection_beers.map(row => row.beer_id),
    3,
  );
  await upsertBeerLog(
    jamie.id,
    classics.collection_beers.slice(0, 4).map(row => row.beer_id),
    2,
  );
  await upsertBeerLog(
    casey.id,
    world.collection_beers.slice(0, 2).map(row => row.beer_id),
  );

  await upsertBadge(alex.id, fresh.id, 1, true);
  await upsertBadge(jamie.id, classics.id, 0.5, false);
  await upsertBadge(casey.id, world.id, 0.25, false);
}

async function main() {
  const adminOnly = process.argv.includes('--admin-only');
  const usersToSeed = adminOnly
    ? TEST_USERS.filter(testUser => ['local-alex', 'local-jamie'].includes(testUser.uid))
    : TEST_USERS;
  const profiles = new Map();
  for (const testUser of usersToSeed) {
    await upsertAuthUser(testUser);
    profiles.set(testUser.uid, await upsertProfile(testUser));
  }
  if (!adminOnly) {
    await seedRelationships(profiles);
    await seedActivity(profiles);
  }
  await seedLocalAdminAccess();

  console.log('Local Firebase Auth Emulator users, Postgres profiles, and admin roles are ready.');
  const passwordAudience = adminOnly ? 'local admin accounts' : 'all four test users';
  console.log(`Sign-in password for ${passwordAudience}: ${LOCAL_TEST_PASSWORD}`);
  for (const testUser of usersToSeed) {
    const role =
      testUser.uid === 'local-alex' ? 'owner' : testUser.uid === 'local-jamie' ? 'admin' : 'user';
    console.log(`  ${testUser.email} (${role})`);
  }
}

main()
  .catch(error => {
    console.error('Failed to seed local test users.', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    await firebaseApp.delete();
  });
