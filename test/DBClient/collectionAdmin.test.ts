/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  addBeerToCollectionWithHistory,
  createCollectionWithHistory,
  removeBeerFromCollectionWithHistory,
  retireCollectionWithHistory,
  updateCollectionWithHistory,
} from '../../src/DBclient/collectionAdmin';

const collection = {
  id: 3,
  name: 'Northwest',
  description: 'Regional beers',
  difficulty: 2,
  retired_at: null,
};

function fakePrisma(overrides: any = {}) {
  const tx: any = {
    $queryRawUnsafe: jest.fn(async () => []),
    collections: {
      create: jest.fn(async ({ data }) => ({ id: 3, ...data, retired_at: null })),
      findUnique: jest.fn(async () => collection),
      update: jest.fn(async ({ data }) => ({ ...collection, ...data })),
    },
    collection_beers: {
      create: jest.fn(async ({ data }) => ({ id: 9, ...data })),
      findUnique: jest.fn(async () => ({ id: 9, collection_id: 3, beer_id: 7 })),
      findMany: jest.fn(async () => [{ beer_id: 7 }, { beer_id: 8 }]),
      delete: jest.fn(async () => ({ id: 9, collection_id: 3, beer_id: 7 })),
    },
    collection_history_events: { create: jest.fn(async ({ data }) => data) },
    ...overrides,
  };
  return { tx, prisma: { $transaction: jest.fn(async (callback: any) => callback(tx)) } as any };
}

it('creates and updates collections with an append-only before/after snapshot', async () => {
  const { tx, prisma } = fakePrisma();
  await createCollectionWithHistory(
    prisma,
    { name: 'Northwest', description: 'Regional beers', difficulty: 2 },
    'admin-uid',
  );
  await updateCollectionWithHistory(
    prisma,
    3,
    { name: 'Updated', description: 'Regional beers', difficulty: 3 },
    'admin-uid',
  );
  expect(tx.collection_history_events.create).toHaveBeenCalledTimes(2);
  expect(tx.collection_history_events.create.mock.calls[0][0].data.action).toBe('created');
  expect(tx.collection_history_events.create.mock.calls[1][0].data).toMatchObject({
    collection_id: 3,
    action: 'updated',
    actor_uid: 'admin-uid',
    before_data: { id: 3, name: 'Northwest', difficulty: 2 },
    after_data: { id: 3, name: 'Updated', difficulty: 3 },
  });
});

it('adds a member and records the membership change', async () => {
  const { tx, prisma } = fakePrisma();
  await addBeerToCollectionWithHistory(prisma, 3, 7, 'admin-uid');
  expect(tx.collection_beers.create).toHaveBeenCalledWith({
    data: { collection_id: 3, beer_id: 7 },
  });
  expect(tx.collection_history_events.create).toHaveBeenCalledWith({
    data: {
      collection_id: 3,
      action: 'member_added',
      actor_uid: 'admin-uid',
      before_data: { beer_id: 7, included: false },
      after_data: { beer_id: 7, included: true },
    },
  });
});

it('records membership removal while leaving the earned badge table untouched', async () => {
  const { tx, prisma } = fakePrisma();
  await removeBeerFromCollectionWithHistory(prisma, 3, 7, 'admin-uid');
  expect(tx.collection_beers.delete).toHaveBeenCalledTimes(1);
  expect(tx.collection_history_events.create).toHaveBeenCalledWith({
    data: {
      collection_id: 3,
      action: 'member_removed',
      actor_uid: 'admin-uid',
      before_data: { beer_id: 7, included: true },
      after_data: { beer_id: 7, included: false },
    },
  });
});

it('retires without deleting the collection or its member list and records the snapshot', async () => {
  const { tx, prisma } = fakePrisma();
  const result = await retireCollectionWithHistory(prisma, 3, 'admin-uid');
  expect(result?.retired_at).toBeInstanceOf(Date);
  expect(tx.collections.update).toHaveBeenCalledWith({
    where: { id: 3 },
    data: { retired_at: expect.any(Date), updated_at: expect.any(Date) },
  });
  expect(tx.collection_beers.findMany).toHaveBeenCalled();
  expect(tx.collection_history_events.create).toHaveBeenCalledWith({
    data: {
      collection_id: 3,
      action: 'retired',
      actor_uid: 'admin-uid',
      before_data: {
        id: 3,
        name: 'Northwest',
        description: 'Regional beers',
        difficulty: 2,
        retired_at: null,
        beer_ids: [7, 8],
      },
      after_data: {
        id: 3,
        name: 'Northwest',
        description: 'Regional beers',
        difficulty: 2,
        retired_at: expect.any(String),
        beer_ids: [7, 8],
      },
    },
  });
  expect(tx.collections).not.toHaveProperty('delete');
});

it('does not modify retired collections', async () => {
  const retired = { ...collection, retired_at: new Date() };
  const { tx, prisma } = fakePrisma({
    collections: { findUnique: jest.fn(async () => retired), update: jest.fn(), create: jest.fn() },
  });
  expect(
    await updateCollectionWithHistory(
      prisma,
      3,
      { name: 'x', description: 'y', difficulty: 1 },
      'admin',
    ),
  ).toBeNull();
  expect(tx.collections.update).not.toHaveBeenCalled();
});
