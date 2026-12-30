import { artworkAdminDb, verifiedArtworkAdminDb } from '../../src/Artwork/adminDb';

const live = process.env.ARTWORK_ROLE_LIVE === '1' ? test : test.skip;

live('invalid database password fails closed on the dedicated role', async () => {
  const original = process.env.DATABASE_URL_ARTWORK_ADMIN || '';
  const url = new URL(process.env.ARTWORK_ROLE_INVALID_URL || 'invalid:');
  if (
    !/^bp-artwork-roles-[a-f0-9]{16}$/.test(process.env.ARTWORK_ROLE_TEST_RUN || '') ||
    url.protocol !== 'postgresql:' ||
    url.hostname !== '127.0.0.1' ||
    !url.port ||
    ['54329', '54339'].includes(url.port) ||
    url.pathname !== '/beerpassport' ||
    url.username !== 'beerpassport_artwork_admin' ||
    url.search ||
    url.hash
  )
    throw new Error('Explicit disposable role-test connection required');
  try {
    process.env.DATABASE_URL_ARTWORK_ADMIN = url.toString();
    await expect(verifiedArtworkAdminDb()).rejects.toThrow(
      'Artwork administration database unavailable.',
    );
  } finally {
    await artworkAdminDb().$disconnect();
    process.env.DATABASE_URL_ARTWORK_ADMIN = original;
  }
});
