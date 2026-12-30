/**
 * Route tests for src/Routes/userbadges.ts.
 *
 * The badge endpoints are a thin passthrough over userBadgeClient; the
 * mobile client depends on the exact wire shapes:
 *   GET /api/userbadges/              -> the badge array, verbatim
 *   GET /api/userbadges/completedcount-> { badgeCount: number }
 *   GET /api/userbadges/:id           -> the badge array for that user
 * The DB client is mocked; behavior of the client itself (stored vs live
 * merge, durability) is covered in test/DBClient/userBadgeClient.test.ts.
 */
import express from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import userbadgeRoutes from '../../src/Routes/userbadges';
import { calculateCollectionProgress, getUserBadgeCount } from '../../src/DBclient/userBadgeClient';

jest.mock('../../src/Discovery/db', () => ({ getPrisma: jest.fn(() => ({})) }));
jest.mock('../../src/Artwork/catalog', () => ({
  artworkTheme: () => 'day',
  collectionArtwork: jest.fn(async (...args: unknown[]) => args[1]),
}));
jest.mock('../../src/DBclient/userBadgeClient', () => ({
  calculateCollectionProgress: jest.fn(),
  getUserBadgeCount: jest.fn(),
}));
// The :id route now consults the privacy guard (finding F-4). These
// tests pin the legacy wire shapes, so the guard is mocked to allow;
// real guard behavior is covered in test/Routes/privacy.test.ts and
// test/DBClient/privacy.test.ts.
jest.mock('../../src/DBclient/privacy', () => ({
  canViewUserActivity: jest.fn(() => Promise.resolve(true)),
}));

const mockProgress = calculateCollectionProgress as unknown as jest.Mock;
const mockCount = getUserBadgeCount as unknown as jest.Mock;

const BADGE_LIST = [
  {
    id: 'a'.repeat(64),
    user_id: 7,
    earned: true,
    progress: 1,
    updated_at: new Date('2026-01-01T00:00:00Z'),
    collection: { id: 1, name: 'IPA Tour', difficulty: 2, description: 'Drink the IPAs' },
  },
  {
    id: 'b'.repeat(64),
    user_id: 7,
    earned: false,
    progress: 0.5,
    updated_at: new Date('2026-01-01T00:00:00Z'),
    collection: { id: 2, name: 'Stout Set', difficulty: 3, description: 'Drink the stouts' },
  },
];

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  // Stand-in for the auth middleware: routes read res.locals.user.id.
  app.use((req, res, next) => {
    res.locals.user = { id: 7 };
    next();
  });
  app.use(userbadgeRoutes);
  await new Promise<void>(resolve => {
    server = app.listen(0, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe('GET /api/userbadges/', () => {
  it('returns the badge array verbatim for the signed-in user', async () => {
    mockProgress.mockResolvedValue(BADGE_LIST);
    const res = await fetch(`${baseUrl}/api/userbadges/`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(mockProgress).toHaveBeenCalledWith(7);
    expect(body).toHaveLength(2);
    expect(body[0]).toEqual({
      id: 'a'.repeat(64),
      user_id: 7,
      earned: true,
      progress: 1,
      updated_at: '2026-01-01T00:00:00.000Z',
      collection: {
        id: 1,
        name: 'IPA Tour',
        difficulty: 2,
        description: 'Drink the IPAs',
      },
    });
    expect(Object.keys(body[0]).sort()).toEqual([
      'collection',
      'earned',
      'id',
      'progress',
      'updated_at',
      'user_id',
    ]);
  });

  it('keeps the legacy 404 body when the client finds nothing', async () => {
    mockProgress.mockResolvedValue(null);
    const res = await fetch(`${baseUrl}/api/userbadges/`);
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ Error: 'UserBadges not found' });
  });
});

describe('GET /api/userbadges/completedcount', () => {
  it('returns exactly { badgeCount }', async () => {
    mockCount.mockResolvedValue(3);
    const res = await fetch(`${baseUrl}/api/userbadges/completedcount`);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ badgeCount: 3 });
    expect(mockCount).toHaveBeenCalledWith(7);
  });
});

describe('GET /api/userbadges/:id', () => {
  it('returns the badge array for the requested user id', async () => {
    mockProgress.mockResolvedValue(BADGE_LIST);
    const res = await fetch(`${baseUrl}/api/userbadges/42`);
    expect(res.status).toBe(200);
    expect(mockProgress).toHaveBeenCalledWith(42);
    const body = await res.json();
    expect(body).toHaveLength(2);
  });
});
