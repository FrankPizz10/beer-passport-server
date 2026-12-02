/**
 * Route tests for Instagram-style private accounts (finding F-4).
 *
 * Runs the real friends, users, userbeers, and userbadges routers over
 * HTTP against an in-memory fake of the Prisma surface
 * (test/privacyFake.ts), with the real privacy guard and the real
 * userclient DB functions. Only the badge client (payload source for
 * the badge route) and the push sender are mocked. The caller is chosen
 * per request with the x-test-user-id header, standing in for
 * decodeUserToken.
 *
 * Seeded world:
 *   2 stranger (public), 3 fan (public), 4 pub (public target),
 *   5 priv (private target), 6 hermit (private, fan is an approved
 *   follow via a stored pair), 8 social (public, pair with fan).
 */
import express from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { createPrivacyFake } from '../privacyFake';

const mockFake = createPrivacyFake();

jest.mock('../../src/index', () => ({
  prismaCtx: {
    // Lazy: routes read prismaCtx.prisma at call time, after mockFake
    // is initialized.
    get prisma() {
      return mockFake.prisma;
    },
  },
}));
jest.mock('../../src/Notifications/sendNotifications', () => ({
  sendNotifications: jest.fn(),
}));
jest.mock('../../src/DBclient/userBadgeClient', () => ({
  calculateCollectionProgress: jest.fn(),
  getUserBadgeCount: jest.fn(),
  calcCollectionProgressionForUserBeer: jest.fn(),
  recordEarnedBadges: jest.fn(),
}));

import friendRoutes from '../../src/Routes/friends';
import userRoutes from '../../src/Routes/users';
import userbeerRoutes from '../../src/Routes/userbeers';
import userbadgeRoutes from '../../src/Routes/userbadges';
import { calculateCollectionProgress } from '../../src/DBclient/userBadgeClient';
import { sendNotifications } from '../../src/Notifications/sendNotifications';

const mockProgress = calculateCollectionProgress as unknown as jest.Mock;
const mockPush = sendNotifications as unknown as jest.Mock;

const BADGE_LIST = [
  {
    id: 'a'.repeat(64),
    user_id: 6,
    earned: true,
    progress: 1,
    updated_at: new Date('2026-01-01T00:00:00Z'),
    collection: { id: 1, name: 'IPA Tour', difficulty: 2, description: 'Drink the IPAs' },
  },
];

const STRANGER = 2;
const FAN = 3;
const PUB = 4;
const PRIV = 5;
const HERMIT = 6;
const SOCIAL = 8;

let server: Server;
let baseUrl: string;

const asUser = (id: number) => ({ 'x-test-user-id': String(id) });

const seedWorld = () => {
  mockFake.reset();
  mockFake.addUser({
    id: STRANGER,
    user_name: 'stranger',
    private: false,
    notification_token: null,
  });
  mockFake.addUser({ id: FAN, user_name: 'fan', private: false, notification_token: null });
  mockFake.addUser({ id: PUB, user_name: 'pub', private: false, notification_token: null });
  mockFake.addUser({ id: PRIV, user_name: 'priv', private: true, notification_token: null });
  mockFake.addUser({ id: HERMIT, user_name: 'hermit', private: true, notification_token: null });
  mockFake.addUser({ id: SOCIAL, user_name: 'social', private: false, notification_token: null });
  // fan is an approved follow of hermit and of social.
  mockFake.addPair(FAN, HERMIT);
  mockFake.addPair(FAN, SOCIAL);
  mockFake.addUserBeer({ user_id: HERMIT, beer_id: 10, liked: true });
  mockFake.addUserBeer({ user_id: HERMIT, beer_id: 11, liked: false });
  mockFake.addUserBeer({ user_id: PUB, beer_id: 10, liked: true });
  mockFake.addUserBeer({ user_id: SOCIAL, beer_id: 12, liked: true });
};

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  // Stand-in for decodeUserToken: the caller is chosen per request.
  app.use((req, res, next) => {
    const id = parseInt(req.header('x-test-user-id') ?? '');
    const user = mockFake.users.find(u => u.id === id);
    res.locals.user = { id, user_name: user ? user.user_name : 'unknown' };
    next();
  });
  app.use(friendRoutes);
  app.use(userRoutes);
  app.use(userbeerRoutes);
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
  seedWorld();
  mockProgress.mockResolvedValue(BADGE_LIST);
});

describe('POST /api/friends/:user2 (add flow)', () => {
  it('creates the pair immediately for a public target, as before', async () => {
    const res = await fetch(`${baseUrl}/api/friends/${PUB}`, {
      method: 'POST',
      headers: asUser(STRANGER),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.user_1).toBe(STRANGER);
    expect(body.user_2).toBe(PUB);
    expect(mockFake.pairs).toHaveLength(3);
    expect(mockFake.requests).toHaveLength(0);
  });

  it('creates a follow request and no pair for a private target', async () => {
    const res = await fetch(`${baseUrl}/api/friends/${PRIV}`, {
      method: 'POST',
      headers: asUser(STRANGER),
    });
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.requester_id).toBe(STRANGER);
    expect(body.target_id).toBe(PRIV);
    expect(mockFake.requests).toHaveLength(1);
    expect(mockFake.pairs.some(p => p.user_1 === STRANGER && p.user_2 === PRIV)).toBe(false);
    // The target is notified through the existing notifications table
    // with the new FOLLOW_REQUEST type.
    const upsertCalls = mockFake.prisma.notifications.upsert.mock.calls;
    expect(
      upsertCalls.some(
        call => call[0].create.type === 'FOLLOW_REQUEST' && call[0].create.user_id === PRIV,
      ),
    ).toBe(true);
  });

  it('is idempotent when the request is repeated while pending', async () => {
    await fetch(`${baseUrl}/api/friends/${PRIV}`, { method: 'POST', headers: asUser(STRANGER) });
    const res = await fetch(`${baseUrl}/api/friends/${PRIV}`, {
      method: 'POST',
      headers: asUser(STRANGER),
    });
    expect(res.status).toBe(202);
    expect(mockFake.requests).toHaveLength(1);
  });

  it('notifies and pushes only once across two identical requests', async () => {
    // Give the private target a push token so the push path fires.
    const priv = mockFake.users.find(u => u.id === PRIV);
    if (priv) {
      priv.notification_token = 'expo-token-priv';
    }
    const first = await fetch(`${baseUrl}/api/friends/${PRIV}`, {
      method: 'POST',
      headers: asUser(STRANGER),
    });
    expect(first.status).toBe(202);
    const second = await fetch(`${baseUrl}/api/friends/${PRIV}`, {
      method: 'POST',
      headers: asUser(STRANGER),
    });
    expect(second.status).toBe(202);
    expect(mockFake.requests).toHaveLength(1);
    // The repeat returns the existing row but sends nothing again: no
    // second notification upsert (which would bump updated_at) and no
    // second push.
    const followRequestUpserts = mockFake.prisma.notifications.upsert.mock.calls.filter(
      call => call[0].create.type === 'FOLLOW_REQUEST',
    );
    expect(followRequestUpserts).toHaveLength(1);
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenCalledWith(['expo-token-priv'], {
      title: 'Follow Request',
      body: 'stranger requested to follow you',
    });
  });

  it('keeps the existing rejection when a pair already exists', async () => {
    mockFake.addPair(STRANGER, PUB);
    const res = await fetch(`${baseUrl}/api/friends/${PUB}`, {
      method: 'POST',
      headers: asUser(STRANGER),
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ Error: 'Cannot add friend' });
    expect(mockFake.requests).toHaveLength(0);
  });

  it('keeps the existing rejection for a nonexistent target', async () => {
    const res = await fetch(`${baseUrl}/api/friends/999`, {
      method: 'POST',
      headers: asUser(STRANGER),
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ Error: 'Cannot add friend' });
  });
});

describe('follow request management', () => {
  beforeEach(async () => {
    await fetch(`${baseUrl}/api/friends/${PRIV}`, { method: 'POST', headers: asUser(STRANGER) });
  });

  it('lists incoming requests for the target with the F-3 requester projection', async () => {
    const res = await fetch(`${baseUrl}/api/friends/requests`, { headers: asUser(PRIV) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveLength(1);
    expect(body[0].requester_id).toBe(STRANGER);
    expect(body[0].requester).toEqual({ id: STRANGER, user_name: 'stranger', private: false });
    expect(Object.keys(body[0].requester).sort()).toEqual(['id', 'private', 'user_name']);
  });

  it('lists nothing for a user who is not the target', async () => {
    const res = await fetch(`${baseUrl}/api/friends/requests`, { headers: asUser(STRANGER) });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual([]);
  });

  it('approve creates exactly one canonical pair and clears the request', async () => {
    const res = await fetch(`${baseUrl}/api/friends/requests/${STRANGER}/approve`, {
      method: 'POST',
      headers: asUser(PRIV),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.user_1).toBe(STRANGER);
    expect(body.user_2).toBe(PRIV);
    expect(
      mockFake.pairs.filter(
        p =>
          (p.user_1 === STRANGER && p.user_2 === PRIV) ||
          (p.user_1 === PRIV && p.user_2 === STRANGER),
      ),
    ).toHaveLength(1);
    expect(mockFake.requests).toHaveLength(0);
  });

  it('approve with no pending request is a clean 404', async () => {
    const res = await fetch(`${baseUrl}/api/friends/requests/${FAN}/approve`, {
      method: 'POST',
      headers: asUser(PRIV),
    });
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ Error: 'Follow request not found' });
  });

  it('decline clears the request without creating a pair', async () => {
    const res = await fetch(`${baseUrl}/api/friends/requests/${STRANGER}/decline`, {
      method: 'POST',
      headers: asUser(PRIV),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ count: 1 });
    expect(mockFake.requests).toHaveLength(0);
    expect(
      mockFake.pairs.some(
        p =>
          (p.user_1 === STRANGER && p.user_2 === PRIV) ||
          (p.user_1 === PRIV && p.user_2 === STRANGER),
      ),
    ).toBe(false);
  });

  it('decline with no pending request is a clean 404', async () => {
    const res = await fetch(`${baseUrl}/api/friends/requests/${FAN}/decline`, {
      method: 'POST',
      headers: asUser(PRIV),
    });
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ Error: 'Follow request not found' });
  });

  it('approve after decline is a 404 and creates no pair', async () => {
    const decline = await fetch(`${baseUrl}/api/friends/requests/${STRANGER}/decline`, {
      method: 'POST',
      headers: asUser(PRIV),
    });
    expect(decline.status).toBe(200);
    const approve = await fetch(`${baseUrl}/api/friends/requests/${STRANGER}/approve`, {
      method: 'POST',
      headers: asUser(PRIV),
    });
    expect(approve.status).toBe(404);
    await expect(approve.json()).resolves.toEqual({ Error: 'Follow request not found' });
    expect(mockFake.requests).toHaveLength(0);
    expect(
      mockFake.pairs.some(
        p =>
          (p.user_1 === STRANGER && p.user_2 === PRIV) ||
          (p.user_1 === PRIV && p.user_2 === STRANGER),
      ),
    ).toBe(false);
  });

  it('decline after approve is a 404 and the approved pair stays', async () => {
    const approve = await fetch(`${baseUrl}/api/friends/requests/${STRANGER}/approve`, {
      method: 'POST',
      headers: asUser(PRIV),
    });
    expect(approve.status).toBe(200);
    const decline = await fetch(`${baseUrl}/api/friends/requests/${STRANGER}/decline`, {
      method: 'POST',
      headers: asUser(PRIV),
    });
    expect(decline.status).toBe(404);
    await expect(decline.json()).resolves.toEqual({ Error: 'Follow request not found' });
    expect(mockFake.requests).toHaveLength(0);
    expect(
      mockFake.pairs.some(
        p =>
          (p.user_1 === STRANGER && p.user_2 === PRIV) ||
          (p.user_1 === PRIV && p.user_2 === STRANGER),
      ),
    ).toBe(true);
  });

  it('the requester can cancel their own pending request via the remove-friend call', async () => {
    const res = await fetch(`${baseUrl}/api/friends/${PRIV}`, {
      method: 'DELETE',
      headers: asUser(STRANGER),
    });
    expect(res.status).toBe(200);
    // Response stays the friends deleteMany result, as before.
    await expect(res.json()).resolves.toEqual({ count: 0 });
    expect(mockFake.requests).toHaveLength(0);
  });
});

describe('activity enforcement', () => {
  it('denies a private non-follow on tried beers with 403', async () => {
    const res = await fetch(`${baseUrl}/api/triedbeers/${HERMIT}`, { headers: asUser(STRANGER) });
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ Error: 'This account is private' });
  });

  it('allows an approved follow on tried beers', async () => {
    const res = await fetch(`${baseUrl}/api/triedbeers/${HERMIT}`, { headers: asUser(FAN) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveLength(2);
  });

  it('returns the owner payload byte-for-byte on their own tried beers', async () => {
    const res = await fetch(`${baseUrl}/api/triedbeers/${HERMIT}`, { headers: asUser(HERMIT) });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual([
      { user_id: HERMIT, beer_id: 10, liked: true },
      { user_id: HERMIT, beer_id: 11, liked: false },
    ]);
  });

  it('denies a private non-follow on liked beers, allows an approved follow', async () => {
    const denied = await fetch(`${baseUrl}/api/likedbeers/${HERMIT}`, {
      headers: asUser(STRANGER),
    });
    expect(denied.status).toBe(403);
    const allowed = await fetch(`${baseUrl}/api/likedbeers/${HERMIT}`, { headers: asUser(FAN) });
    expect(allowed.status).toBe(200);
    const body = await allowed.json();
    expect(body).toHaveLength(1);
  });

  it('denies a private non-follow on the user beer log, allows the owner', async () => {
    const denied = await fetch(`${baseUrl}/api/userbeers/${HERMIT}`, {
      headers: asUser(STRANGER),
    });
    expect(denied.status).toBe(403);
    const own = await fetch(`${baseUrl}/api/userbeers/${HERMIT}`, { headers: asUser(HERMIT) });
    expect(own.status).toBe(200);
  });

  it('denies a private non-follow on badge history, allows follow and owner', async () => {
    const denied = await fetch(`${baseUrl}/api/userbadges/${HERMIT}`, {
      headers: asUser(STRANGER),
    });
    expect(denied.status).toBe(403);
    await expect(denied.json()).resolves.toEqual({ Error: 'This account is private' });
    expect(mockProgress).not.toHaveBeenCalled();
    const allowed = await fetch(`${baseUrl}/api/userbadges/${HERMIT}`, { headers: asUser(FAN) });
    expect(allowed.status).toBe(200);
    const own = await fetch(`${baseUrl}/api/userbadges/${HERMIT}`, { headers: asUser(HERMIT) });
    expect(own.status).toBe(200);
  });

  it('leaves public users viewable by everyone', async () => {
    const res = await fetch(`${baseUrl}/api/triedbeers/${PUB}`, { headers: asUser(STRANGER) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveLength(1);
  });

  it('leaves a legacy user who never touched the setting fully viewable', async () => {
    mockFake.addUser({ id: 7, user_name: 'legacy', private: false, notification_token: null });
    mockFake.addUserBeer({ user_id: 7, beer_id: 10, liked: true });
    const res = await fetch(`${baseUrl}/api/triedbeers/7`, { headers: asUser(STRANGER) });
    expect(res.status).toBe(200);
  });
});

describe('PUT /api/users/me/privacy', () => {
  it('persists the flag for the caller and returns the basic projection', async () => {
    const res = await fetch(`${baseUrl}/api/users/me/privacy`, {
      method: 'PUT',
      headers: { ...asUser(HERMIT), 'content-type': 'application/json' },
      body: JSON.stringify({ private: false }),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ id: HERMIT, user_name: 'hermit', private: false });
    // And the change is effective: a stranger may now view the activity.
    const view = await fetch(`${baseUrl}/api/triedbeers/${HERMIT}`, { headers: asUser(STRANGER) });
    expect(view.status).toBe(200);
  });

  it('changes only the caller flag', async () => {
    await fetch(`${baseUrl}/api/users/me/privacy`, {
      method: 'PUT',
      headers: { ...asUser(HERMIT), 'content-type': 'application/json' },
      body: JSON.stringify({ private: false }),
    });
    expect(mockFake.users.find(u => u.id === PRIV)?.private).toBe(true);
  });

  it('keeps existing pairs approved when a user switches to private', async () => {
    const res = await fetch(`${baseUrl}/api/users/me/privacy`, {
      method: 'PUT',
      headers: { ...asUser(SOCIAL), 'content-type': 'application/json' },
      body: JSON.stringify({ private: true }),
    });
    expect(res.status).toBe(200);
    // fan's pair with social predates the switch: still an approved follow.
    const followView = await fetch(`${baseUrl}/api/triedbeers/${SOCIAL}`, {
      headers: asUser(FAN),
    });
    expect(followView.status).toBe(200);
    const strangerView = await fetch(`${baseUrl}/api/triedbeers/${SOCIAL}`, {
      headers: asUser(STRANGER),
    });
    expect(strangerView.status).toBe(403);
  });

  it('an add made after the target switches to private creates a request, not a pair', async () => {
    const toggle = await fetch(`${baseUrl}/api/users/me/privacy`, {
      method: 'PUT',
      headers: { ...asUser(PUB), 'content-type': 'application/json' },
      body: JSON.stringify({ private: true }),
    });
    expect(toggle.status).toBe(200);
    const res = await fetch(`${baseUrl}/api/friends/${PUB}`, {
      method: 'POST',
      headers: asUser(STRANGER),
    });
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.requester_id).toBe(STRANGER);
    expect(body.target_id).toBe(PUB);
    expect(mockFake.requests).toHaveLength(1);
    expect(
      mockFake.pairs.some(
        p =>
          (p.user_1 === STRANGER && p.user_2 === PUB) ||
          (p.user_1 === PUB && p.user_2 === STRANGER),
      ),
    ).toBe(false);
  });

  it('rejects a missing or non-boolean private value', async () => {
    const missing = await fetch(`${baseUrl}/api/users/me/privacy`, {
      method: 'PUT',
      headers: { ...asUser(HERMIT), 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(missing.status).toBe(400);
    await expect(missing.json()).resolves.toEqual({ Error: 'Missing private' });
    const wrongType = await fetch(`${baseUrl}/api/users/me/privacy`, {
      method: 'PUT',
      headers: { ...asUser(HERMIT), 'content-type': 'application/json' },
      body: JSON.stringify({ private: 'yes' }),
    });
    expect(wrongType.status).toBe(400);
  });
});
