import { Prisma, PrismaClient } from '@prisma/client';

type CollectionInput = { name: string; description: string; difficulty: number };
type CollectionRecord = {
  id: number;
  name: string;
  description: string;
  difficulty: number;
  retired_at: Date | null;
};

const snapshot = (collection: CollectionRecord, beerIds?: number[]) => ({
  id: collection.id,
  name: collection.name,
  description: collection.description,
  difficulty: collection.difficulty,
  retired_at: collection.retired_at ? new Date(collection.retired_at).toISOString() : null,
  ...(beerIds ? { beer_ids: beerIds } : {}),
});

async function appendHistory(
  tx: Prisma.TransactionClient,
  collectionId: number,
  action: string,
  actorUid: string,
  before: Prisma.InputJsonValue,
  after: Prisma.InputJsonValue,
) {
  await tx.collection_history_events.create({
    data: {
      collection_id: collectionId,
      action,
      actor_uid: actorUid,
      before_data: before,
      after_data: after,
    },
  });
}

export async function createCollectionWithHistory(
  prisma: PrismaClient,
  input: CollectionInput,
  actorUid: string,
) {
  return prisma.$transaction(async tx => {
    const collection = await tx.collections.create({ data: input });
    await appendHistory(tx, collection.id, 'created', actorUid, {}, snapshot(collection));
    return collection;
  });
}

export async function updateCollectionWithHistory(
  prisma: PrismaClient,
  id: number,
  input: CollectionInput,
  actorUid: string,
) {
  return prisma.$transaction(async tx => {
    await tx.$queryRawUnsafe('SELECT id FROM collections WHERE id = $1 FOR UPDATE', id);
    const before = await tx.collections.findUnique({ where: { id } });
    if (!before || before.retired_at) return null;
    const after = await tx.collections.update({
      where: { id },
      data: { ...input, updated_at: new Date() },
    });
    await appendHistory(tx, id, 'updated', actorUid, snapshot(before), snapshot(after));
    return after;
  });
}

export async function addBeerToCollectionWithHistory(
  prisma: PrismaClient,
  collectionId: number,
  beerId: number,
  actorUid: string,
) {
  return prisma.$transaction(async tx => {
    await tx.$queryRawUnsafe('SELECT id FROM collections WHERE id = $1 FOR UPDATE', collectionId);
    const collection = await tx.collections.findUnique({ where: { id: collectionId } });
    if (!collection || collection.retired_at) return null;
    const membership = await tx.collection_beers.create({
      data: { collection_id: collectionId, beer_id: beerId },
    });
    await tx.collections.update({
      where: { id: collectionId },
      data: { updated_at: new Date() },
    });
    await appendHistory(
      tx,
      collectionId,
      'member_added',
      actorUid,
      { beer_id: beerId, included: false },
      { beer_id: beerId, included: true },
    );
    return membership;
  });
}

export async function removeBeerFromCollectionWithHistory(
  prisma: PrismaClient,
  collectionId: number,
  beerId: number,
  actorUid: string,
) {
  return prisma.$transaction(async tx => {
    await tx.$queryRawUnsafe('SELECT id FROM collections WHERE id = $1 FOR UPDATE', collectionId);
    const collection = await tx.collections.findUnique({ where: { id: collectionId } });
    if (!collection || collection.retired_at) return null;
    const where = { collection_id_beer_id: { collection_id: collectionId, beer_id: beerId } };
    const membership = await tx.collection_beers.findUnique({ where });
    if (!membership) return null;
    const removed = await tx.collection_beers.delete({ where });
    await tx.collections.update({
      where: { id: collectionId },
      data: { updated_at: new Date() },
    });
    await appendHistory(
      tx,
      collectionId,
      'member_removed',
      actorUid,
      { beer_id: beerId, included: true },
      { beer_id: beerId, included: false },
    );
    return removed;
  });
}

export async function retireCollectionWithHistory(
  prisma: PrismaClient,
  id: number,
  actorUid: string,
) {
  return prisma.$transaction(async tx => {
    await tx.$queryRawUnsafe('SELECT id FROM collections WHERE id = $1 FOR UPDATE', id);
    const before = await tx.collections.findUnique({ where: { id } });
    if (!before) return null;
    if (before.retired_at) return before;
    const members = await tx.collection_beers.findMany({
      where: { collection_id: id },
      select: { beer_id: true },
      orderBy: { beer_id: 'asc' },
    });
    const beerIds = members.map(member => member.beer_id);
    const after = await tx.collections.update({
      where: { id },
      data: { retired_at: new Date(), updated_at: new Date() },
    });
    await appendHistory(
      tx,
      id,
      'retired',
      actorUid,
      snapshot(before, beerIds),
      snapshot(after, beerIds),
    );
    return after;
  });
}
