/**
 * Reconcile stored user_badges with currently provable completions.
 *
 * WHAT IT DOES (purely additive, evidence-based):
 *   For every user, it computes collection completion from CURRENT data
 *   (the same rule the badge endpoints use: every beer in a non-empty
 *   collection is present in the user's beer log) and records an earned
 *   user_badges row for each completion that is not already stored as
 *   earned. Existing rows are never deleted, un-earned, or regressed;
 *   earned_at is filled from the row's created_at when already earned,
 *   or stamped at apply time for newly recorded rows.
 *
 * WHAT IT CANNOT DO:
 *   A badge that was earned in the past but whose membership has since
 *   changed (beers removed from the log, beers removed from the
 *   collection) leaves NO trace in current data. Those awards are NOT
 *   reconstructed here and must not be invented. This script only records
 *   completions that current data still proves.
 *
 * USAGE:
 *   DATABASE_URL=postgresql://... node scripts/reconcile-user-badges.js
 *       Dry run (default): prints what would be recorded, writes nothing.
 *   DATABASE_URL=postgresql://... node scripts/reconcile-user-badges.js --apply
 *       Applies the recording. Idempotent: safe to re-run; a second run
 *       records nothing new.
 *
 * Plain Node.js on purpose: the repo has no ts-node, and this script must
 * run against a built checkout with only @prisma/client available.
 */
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');

const APPLY = process.argv.includes('--apply');

async function main() {
  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
  });
  try {
    const [collections, users] = await Promise.all([
      prisma.collections.findMany({
        include: { collection_beers: { select: { beer_id: true } } },
      }),
      prisma.users.findMany({ select: { id: true } }),
    ]);
    const nonEmptyCollections = collections.filter(
      c => c.collection_beers.length > 0,
    );

    let wouldRecord = 0;
    let alreadyStored = 0;
    const perCollection = new Map();

    for (const user of users) {
      const [userBeers, stored] = await Promise.all([
        prisma.user_beers.findMany({
          where: { user_id: user.id },
          select: { beer_id: true },
        }),
        prisma.user_badges.findMany({ where: { user_id: user.id } }),
      ]);
      const logged = new Set(userBeers.map(b => b.beer_id));
      const storedEarned = new Set(
        stored.filter(r => r.earned).map(r => r.collection_id),
      );

      for (const collection of nonEmptyCollections) {
        const complete = collection.collection_beers.every(b =>
          logged.has(b.beer_id),
        );
        if (!complete) continue;
        if (storedEarned.has(collection.id)) {
          alreadyStored += 1;
          continue;
        }
        wouldRecord += 1;
        perCollection.set(
          collection.id,
          (perCollection.get(collection.id) || 0) + 1,
        );
        console.log(
          `${APPLY ? 'RECORD' : 'WOULD RECORD'} user=${user.id} collection=${collection.id} (${collection.name})`,
        );
        if (APPLY) {
          const now = new Date();
          await prisma.user_badges.upsert({
            where: {
              user_id_collection_id: {
                user_id: user.id,
                collection_id: collection.id,
              },
            },
            create: {
              user_id: user.id,
              collection_id: collection.id,
              earned: true,
              progress: 1,
              earned_at: now,
            },
            update: { earned: true, progress: 1, updated_at: now },
          });
          await prisma.user_badges.updateMany({
            where: {
              user_id: user.id,
              collection_id: collection.id,
              earned_at: null,
            },
            data: { earned_at: now },
          });
        }
      }
    }

    console.log(
      `\nSummary: users=${users.length} collections=${collections.length} ` +
        `(non-empty=${nonEmptyCollections.length}) alreadyStored=${alreadyStored} ` +
        `${APPLY ? 'recorded' : 'wouldRecord'}=${wouldRecord}`,
    );
    if (!APPLY && wouldRecord > 0) {
      console.log('Dry run only. Re-run with --apply to write these rows.');
    }
    console.log(
      'Note: badges earned in the past whose membership has since changed ' +
        'leave no trace in current data and are NOT reconstructed.',
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
