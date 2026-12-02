/**
 * Privacy guard tests for src/DBclient/privacy.ts (finding F-4).
 *
 * The guard decides who may see a user's activity (tried/liked beers,
 * badges): the owner, anyone while the account is public, and approved
 * follows of a private account, where an approved follow is a row in
 * the friends table. Runs against an in-memory fake of the Prisma
 * surface (test/privacyFake.ts) that matches pairs in either stored
 * orientation, like the real queries.
 */
import { createPrivacyFake } from '../privacyFake';

const mockFake = createPrivacyFake();

jest.mock('../../src/index', () => ({
  prismaCtx: {
    // Lazy: the client under test reads prismaCtx.prisma at call time,
    // after mockFake is initialized.
    get prisma() {
      return mockFake.prisma;
    },
  },
}));

import { canViewUserActivity, usersAreFriends } from '../../src/DBclient/privacy';

const OWNER = 6;
const FOLLOWER = 3;
const STRANGER = 2;

beforeEach(() => {
  mockFake.reset();
  mockFake.addUser({ id: OWNER, user_name: 'owner', private: true, notification_token: null });
  mockFake.addUser({ id: FOLLOWER, user_name: 'fan', private: false, notification_token: null });
  mockFake.addUser({
    id: STRANGER,
    user_name: 'stranger',
    private: false,
    notification_token: null,
  });
});

describe('canViewUserActivity', () => {
  it('always allows the owner, even when private', async () => {
    await expect(canViewUserActivity(OWNER, OWNER)).resolves.toBe(true);
  });

  it('allows anyone when the owner is public', async () => {
    mockFake.addUser({ id: 4, user_name: 'pub', private: false, notification_token: null });
    await expect(canViewUserActivity(STRANGER, 4)).resolves.toBe(true);
  });

  it('treats a legacy user who never touched the setting as public', async () => {
    // users.private defaults to false in the schema, so a legacy user is
    // exactly a row with private = false: fully viewable, no migration.
    mockFake.addUser({ id: 5, user_name: 'legacy', private: false, notification_token: null });
    await expect(canViewUserActivity(STRANGER, 5)).resolves.toBe(true);
  });

  it('allows an approved follow of a private owner (canonical stored pair)', async () => {
    mockFake.addPair(FOLLOWER, OWNER);
    await expect(canViewUserActivity(FOLLOWER, OWNER)).resolves.toBe(true);
  });

  it('allows an approved follow of a private owner (legacy reversed stored pair)', async () => {
    mockFake.addPair(OWNER, FOLLOWER);
    await expect(canViewUserActivity(FOLLOWER, OWNER)).resolves.toBe(true);
  });

  it('denies a non-follow of a private owner', async () => {
    await expect(canViewUserActivity(STRANGER, OWNER)).resolves.toBe(false);
  });

  it('does not treat a pending follow request as an approved follow', async () => {
    mockFake.addRequest(STRANGER, OWNER);
    await expect(canViewUserActivity(STRANGER, OWNER)).resolves.toBe(false);
  });

  it('allows when the owner does not exist, preserving legacy empty results', async () => {
    await expect(canViewUserActivity(STRANGER, 999)).resolves.toBe(true);
  });
});

describe('usersAreFriends', () => {
  it('matches a pair stored in canonical order from both sides', async () => {
    mockFake.addPair(FOLLOWER, OWNER);
    await expect(usersAreFriends(FOLLOWER, OWNER)).resolves.toBe(true);
    await expect(usersAreFriends(OWNER, FOLLOWER)).resolves.toBe(true);
  });

  it('matches a pair stored in legacy reversed order from both sides', async () => {
    mockFake.addPair(OWNER, FOLLOWER);
    await expect(usersAreFriends(FOLLOWER, OWNER)).resolves.toBe(true);
    await expect(usersAreFriends(OWNER, FOLLOWER)).resolves.toBe(true);
  });

  it('is false when no pair exists', async () => {
    await expect(usersAreFriends(STRANGER, OWNER)).resolves.toBe(false);
  });
});
